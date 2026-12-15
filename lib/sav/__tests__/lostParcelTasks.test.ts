import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;

const { rows, savTask } = vi.hoisted(() => {
  const rows: Row[] = [];
  const keyOf = (r: Row) => r.details?.parcel?.key;
  const savTask = {
    findFirst: vi.fn(async ({ where }: any) => rows.filter((r) => r.kind === where.kind && keyOf(r) === where.details.equals).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null),
    create: vi.fn(async ({ data }: any) => {
      const row = { id: `t${rows.length + 1}`, status: "OPEN", decision: null, decidedBy: null, decidedAt: null, unitId: null, lineId: null, createdAt: new Date(Date.now() + rows.length), ...data };
      rows.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id)!, data)),
    findUnique: vi.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const hits = rows.filter((r) => r.id === where.id && (!where.status || r.status === where.status) && (!where.kind || r.kind === where.kind));
      hits.forEach((h) => Object.assign(h, data));
      return { count: hits.length };
    }),
    findMany: vi.fn(async ({ where, orderBy, take }: any) => {
      const hits = rows.filter((r) => r.kind === where.kind && (r.status === "OPEN" || r.createdAt >= where.OR[1].createdAt.gte));
      if (orderBy?.createdAt === "desc") hits.sort((a, b) => b.createdAt - a.createdAt);
      return take ? hits.slice(0, take) : hits;
    }),
  };
  return { rows, savTask };
});

vi.mock("@/app/lib/prisma", () => ({ prisma: { savTask } }));

import { closeLostParcelTask, listSavTasks, lostParcelTaskTitle, lostParcelTasksByKey, openLostParcelTask, refreshLostParcelTask, type LostParcelFacts } from "../tasks";

const facts = (over: Partial<LostParcelFacts> = {}): LostParcelFacts => ({
  key: "996012345612345678",
  carrier: "Poste suisse",
  trackingNumber: "99.60.123456.12345678",
  trackingUrl: "https://www.post.ch/swisspost-tracking?formattedParcelCodes=996012345612345678",
  shippedAt: "2026-12-04T15:00:00.000Z",
  lastScanAt: "2026-12-07T09:00:00.000Z",
  lastScanText: "Arrivée au centre colis",
  carrierStatus: "ON_GOING_DELIVERY",
  carrierStatusText: null,
  businessDays: 3,
  threshold: 3,
  checkedAt: "2026-12-10T07:30:00.000Z",
  movedAt: null,
  ...over,
});

const input = (over: Partial<LostParcelFacts> = {}) => ({ channel: "SHOPIFY", orderRef: "#8101", orderName: "#8101", parcel: facts(over) });

beforeEach(() => {
  rows.length = 0;
  vi.clearAllMocks();
});

describe("the line a lost-parcel task shows", () => {
  it("names the order, the carrier, the number and the silence", () => {
    expect(lostParcelTaskTitle(facts(), "#8101")).toBe("Colis bloqué : commande #8101, Poste suisse 99.60.123456.12345678, aucun nouveau scan depuis 3 jours ouvrés. Chercher avec La Poste ?");
    expect(lostParcelTaskTitle(facts({ lastScanAt: null, businessDays: 1 }), "211307283")).toBe(
      "Colis bloqué : commande 211307283, Poste suisse 99.60.123456.12345678, jamais scanné depuis son départ (1 jour ouvré). Chercher avec La Poste ?"
    );
    expect(lostParcelTaskTitle(facts({ movedAt: "2026-12-10T09:00:00.000Z" }), "#8101")).toContain("Colis reparti");
  });

  it("says when La Poste is no longer asked, after 10 days without news", () => {
    expect(lostParcelTaskTitle(facts({ businessDays: 8, trackingStoppedAt: "2026-12-17T07:30:00.000Z" }), "#8101")).toBe(
      "Colis bloqué : commande #8101, Poste suisse 99.60.123456.12345678, aucun nouveau scan depuis 8 jours ouvrés, suivi arrêté après 10 jours sans nouvelle. Chercher avec La Poste ?"
    );
    expect(lostParcelTaskTitle(facts({ movedAt: "2026-12-07T09:00:00.000Z", trackingStoppedAt: "2026-12-17T07:30:00.000Z" }), "#8101")).toContain(
      "nouveau scan après l'alerte, suivi arrêté après 10 jours sans nouvelle. Fermer si le client est servi."
    );
  });
});

describe("one task per parcel, ever", () => {
  it("opens the task once, then only refreshes it", async () => {
    const first = await openLostParcelTask(input());
    expect(first.created).toBe(true);
    expect(first.task).toMatchObject({ kind: "LOST_PARCEL", orderName: "#8101", channel: "SHOPIFY", status: "OPEN", createdBy: "suivi-colis" });
    expect(first.task.details?.parcel?.key).toBe("996012345612345678");

    const again = await openLostParcelTask(input({ businessDays: 4, checkedAt: "2026-12-11T07:30:00.000Z" }));
    expect(again.created).toBe(false);
    expect(again.task.id).toBe(first.task.id);
    expect(again.task.title).toContain("depuis 4 jours ouvrés");
    expect(again.task.details?.parcel?.checkedAt).toBe("2026-12-11T07:30:00.000Z");
    expect(savTask.create).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it("leaves a decided task as the person left it and never opens a second one", async () => {
    const first = await openLostParcelTask(input());
    rows[0].status = "DISMISSED";
    const again = await openLostParcelTask(input({ businessDays: 9 }));
    expect(again).toMatchObject({ created: false, task: { id: first.task.id, status: "DISMISSED" } });
    expect(again.task.title).toContain("depuis 3 jours ouvrés");
    expect(savTask.update).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it("refuses a parcel without number or order", async () => {
    await expect(openLostParcelTask({ ...input(), orderName: " " })).rejects.toThrow("impossible d'ouvrir la tâche");
    await expect(openLostParcelTask(input({ key: "" }))).rejects.toThrow("impossible d'ouvrir la tâche");
  });

  it("refreshes only an open task, closes it once", async () => {
    const { task } = await openLostParcelTask(input());
    expect(await refreshLostParcelTask(task.id, facts({ movedAt: "2026-12-10T09:00:00.000Z" }))).toBe(true);
    expect(rows[0].title).toContain("Colis reparti");
    expect(await closeLostParcelTask(task.id, "Livré selon La Poste.")).toBe(true);
    expect(rows[0]).toMatchObject({ status: "DONE", decision: "Livré selon La Poste.", decidedBy: "suivi-colis" });
    expect(await closeLostParcelTask(task.id, "encore")).toBe(false);
    expect(await refreshLostParcelTask(task.id, facts())).toBe(false);
  });

  it("keeps on the closed task the reading that closed it, and nothing else of the task changes", async () => {
    const { task } = await openLostParcelTask(input());
    rows[0].details.note = "appel client";
    const title = rows[0].title;
    const delivered = facts({ carrierStatus: "DELIVERED", carrierStatusText: "Distribué", checkedAt: "2026-12-11T07:30:00.000Z" });
    expect(await closeLostParcelTask(task.id, "Livré selon La Poste.", delivered)).toBe(true);
    expect(rows[0]).toMatchObject({ status: "DONE", title, details: { note: "appel client", parcel: { carrierStatus: "DELIVERED", checkedAt: "2026-12-11T07:30:00.000Z" } } });
    // Already decided: the reading is not written over the person's decision.
    expect(await closeLostParcelTask(task.id, "encore", facts({ carrierStatus: "RETURNED" }))).toBe(false);
    expect(rows[0].details.parcel.carrierStatus).toBe("DELIVERED");
  });

  it("keeps the task open when the tracking stops, and says so", async () => {
    const { task } = await openLostParcelTask(input());
    expect(await refreshLostParcelTask(task.id, facts({ businessDays: 8, trackingStoppedAt: "2026-12-17T07:30:00.000Z" }))).toBe(true);
    expect(rows[0]).toMatchObject({ status: "OPEN", decision: null });
    expect(rows[0].title).toContain("suivi arrêté après 10 jours sans nouvelle");
    expect(rows[0].details.parcel.trackingStoppedAt).toBe("2026-12-17T07:30:00.000Z");
  });

  it("finds the tasks by parcel key", async () => {
    await openLostParcelTask(input());
    await openLostParcelTask({ ...input({ key: "996099999988888888", trackingNumber: "996099999988888888" }), orderName: "211307283", channel: "GALAXUS_DIRECT" });
    const map = await lostParcelTasksByKey(new Date("2026-11-01T00:00:00Z"));
    expect([...map.keys()].sort()).toEqual(["996012345612345678", "996099999988888888"]);
    expect(map.get("996099999988888888")).toMatchObject({ status: "OPEN", orderName: "211307283", channel: "GALAXUS_DIRECT" });
  });

  it("reads a bounded list, newest first, and keeps the newest task of a key", async () => {
    await openLostParcelTask(input());
    rows[0].status = "DISMISSED";
    // A second task for the same parcel (a race, an old duplicate): the newest one counts.
    rows.push({ ...rows[0], id: "t-newer", status: "OPEN", createdAt: new Date(rows[0].createdAt.getTime() + 60_000) });
    const map = await lostParcelTasksByKey(new Date("2026-11-01T00:00:00Z"));
    expect(map.get("996012345612345678")).toMatchObject({ id: "t-newer", status: "OPEN" });
    const args = savTask.findMany.mock.calls.at(-1)?.[0];
    expect(args.orderBy).toEqual({ createdAt: "desc" });
    expect(args.take).toBeGreaterThan(0);
  });
});

describe("the SAV day reads stuck parcels apart from the returns", () => {
  it("keeps one kind, or leaves one out", async () => {
    savTask.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await listSavTasks({ status: "OPEN", kind: "LOST_PARCEL", limit: 200 });
    await listSavTasks({ status: "OPEN", notKind: "LOST_PARCEL", limit: 200 });
    const wheres = savTask.findMany.mock.calls.map((c: any[]) => c[0].where);
    expect(wheres[0]).toEqual({ status: "OPEN", kind: "LOST_PARCEL" });
    // The "customer informed" marks of late deliveries (LATE_HANDLED) are never listed as tasks.
    expect(wheres[1]).toEqual({ status: "OPEN", kind: { notIn: ["LATE_HANDLED", "LOST_PARCEL"] } });
  });
});
