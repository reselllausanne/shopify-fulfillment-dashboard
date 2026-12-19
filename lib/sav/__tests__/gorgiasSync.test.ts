import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  tasks: [] as any[],
  updates: [] as any[],
  updateMany: [] as any[],
  marks: [] as any[],
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    savTask: {
      findMany: vi.fn(async (args: any) => (args?.where?.kind === "LATE_HANDLED" ? db.marks : db.tasks)),
      update: vi.fn(async (args: any) => {
        db.updates.push(args);
        return {};
      }),
      updateMany: vi.fn(async (args: any) => {
        db.updateMany.push(args);
        return { count: 1 };
      }),
    },
  },
}));
vi.mock("../gorgiasLinks", () => ({ customerEmailForOrder: vi.fn(async () => "client@example.com"), shopifyOrderEmail: vi.fn(async () => null) }));
vi.mock("../today", () => ({ lateUnits: vi.fn(async () => []) }));
vi.mock("../late", () => ({ LATE_HANDLED_DAYS: 7, LATE_HANDLED_KIND: "LATE_HANDLED", markLateInformed: vi.fn(async () => ({ marked: 1 })) }));

import { lateTicketDueAgain, noteOwnerAnswer, runSavGorgiasPass, ticketForLateOrder, ticketForTask, ticketIdInQuestion } from "../gorgiasSync";

const ENV = { GORGIAS_DOMAIN: "shop", GORGIAS_USER_EMAIL: "contact@shop.ch", GORGIAS_API_KEY: "k", SAV_ACTIONS_ENABLED: "1", NEXT_PUBLIC_BASE_URL: "https://app.example" };
const NOW = new Date("2026-12-15T10:00:00Z");

/** A fake Gorgias: tickets by external id, every call recorded. */
function fakeGorgias(byRef: Record<string, any> = {}, byId: Record<number, any> = {}) {
  const calls: { method: string; path: string; body: any }[] = [];
  let next = 500;
  const fetch = vi.fn(async (url: string, init: any) => {
    const path = url.replace("https://shop.gorgias.com/api", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path.startsWith("/tickets?external_id=")) {
      const ref = decodeURIComponent(path.split("external_id=")[1].split("&")[0]);
      return json({ data: byRef[ref] ? [byRef[ref]] : [] });
    }
    if (method === "GET" && /^\/tickets\/\d+$/.test(path)) return json(byId[Number(path.split("/")[2])] ?? {}, byId[Number(path.split("/")[2])] ? 200 : 404);
    if (method === "POST" && path === "/tickets") return json({ id: ++next }, 201);
    if (method === "POST" && /\/messages$/.test(path)) return json({ id: 9 }, 201);
    if (method === "PUT") return json({ id: 1 });
    return json({}, 404);
  });
  return { calls, deps: { env: ENV, fetch: fetch as any } };
}

const returnTask = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  kind: "RETURN_DECISION",
  orderName: "#8101",
  channel: "SHOPIFY",
  orderRef: "#8101",
  title: "Paire revenue : Nike Dunk Low (42), commande #8101.",
  details: { productName: "Nike Dunk Low", sizeLabel: "42", stockWord: "en contrôle" },
  status: "OPEN",
  decision: null,
  decidedBy: null,
  createdAt: new Date("2026-12-14T09:00:00Z"),
  ...over,
});

beforeEach(() => {
  db.tasks = [];
  db.updates = [];
  db.updateMany = [];
  db.marks = [];
});

describe("ticket drafts", () => {
  it("a returned pair opens a ticket that says what to do and links the order file", () => {
    const d = ticketForTask(returnTask() as any, "https://app.example")!;
    expect(d.subject).toBe("Retour reçu : commande #8101 (Nike Dunk Low, taille 42)");
    expect(d.tags).toEqual(["sav-appli", "sav-retour-recu"]);
    expect(d.note).toMatch(/Rembourser le retour/);
    expect(d.note).toMatch(/SAV 7/);
    expect(d.note).toContain("https://app.example/sav/commande?q=%238101");
  });
  it("a stuck parcel names the carrier number and the template", () => {
    const d = ticketForTask(returnTask({ kind: "LOST_PARCEL", details: { parcel: { carrier: "La Poste", trackingNumber: "99.00.1", trackingUrl: "https://t" } } }) as any, "")!;
    expect(d.subject).toBe("Colis bloqué : commande #8101 (La Poste 99.00.1)");
    expect(d.note).toMatch(/SAV 4/);
    expect(d.note).not.toMatch(/Fiche commande/);
  });
  it("other task kinds open nothing", () => {
    expect(ticketForTask(returnTask({ kind: "LATE_HANDLED" }) as any, "")).toBeNull();
  });
  it("a late order lists its pairs and the late-order rule", () => {
    const d = ticketForLateOrder("#8200", [{ productName: "Jordan 4", sizeLabel: "43", text: "Promesse dépassée de 3 jours.", stateLabel: "achetée", express: true, orderedAt: "2026-12-01T10:00:00Z", ageDays: 14 }], "");
    expect(d.subject).toBe("Retard : commande #8200 (express)");
    expect(d.note).toMatch(/Jordan 4 \(43\) : achetée/);
    expect(d.note).toMatch(/express payé − prix standard, sinon 20 CHF/);
  });
  it("reads the ticket a question came from", () => {
    expect(ticketIdInQuestion("Peut-on rembourser ? (ticket Gorgias 111856619)")).toBe(111856619);
    expect(ticketIdInQuestion("sans ticket")).toBeNull();
  });
  it("reopens a late order's ticket only a week after it was closed", () => {
    expect(lateTicketDueAgain({ status: "closed", closedAt: "2026-12-07T09:00:00Z" }, NOW)).toBe(true);
    expect(lateTicketDueAgain({ status: "closed", closedAt: "2026-12-12T09:00:00Z" }, NOW)).toBe(false);
    expect(lateTicketDueAgain({ status: "open", closedAt: null }, NOW)).toBe(false);
  });
});

describe("one pass", () => {
  it("dry run opens nothing and writes nothing", async () => {
    db.tasks = [returnTask()];
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: false, now: NOW, paceMs: 0, deps: g.deps });
    expect(r.wouldOpen).toHaveLength(1);
    expect(g.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(db.updates).toHaveLength(0);
  });
  it("opens one ticket per task, on the customer, with an internal note, and remembers it", async () => {
    db.tasks = [returnTask()];
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: g.deps });
    const post = g.calls.find((c) => c.method === "POST" && c.path === "/tickets")!;
    expect(post.body.external_id).toBe("savtask:t1");
    expect(post.body.customer).toEqual({ email: "client@example.com" });
    expect(post.body.messages[0]).toMatchObject({ channel: "internal-note", public: false, from_agent: true });
    expect(r.opened).toEqual(["Retour reçu #8101 → ticket 501"]);
    expect(db.updates[0].data.details.gorgiasTicketId).toBe(501);
  });
  it("never opens a second ticket for an event Gorgias already has", async () => {
    db.tasks = [returnTask()];
    const g = fakeGorgias({ "savtask:t1": { id: 77, status: "open" } });
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: g.deps });
    expect(g.calls.some((c) => c.method === "POST" && c.path === "/tickets")).toBe(false);
    expect(r.linked).toHaveLength(1);
    expect(db.updates[0].data.details.gorgiasTicketId).toBe(77);
  });
  it("stops at the per-pass ceiling", async () => {
    db.tasks = [returnTask({ id: "a" }), returnTask({ id: "b" }), returnTask({ id: "c" })];
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, maxNew: 2, deps: g.deps });
    expect(r.opened).toHaveLength(2);
    expect(r.skipped).toHaveLength(1);
  });
  it("a ticket closed in Gorgias closes its task", async () => {
    db.tasks = [returnTask({ details: { gorgiasTicketId: 88 } })];
    const g = fakeGorgias({}, { 88: { id: 88, status: "closed", closed_datetime: "2026-12-15T08:00:00Z" } });
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: g.deps });
    expect(r.tasksClosed).toHaveLength(1);
    expect(db.updateMany[0]).toMatchObject({ where: { id: "t1", status: "OPEN" }, data: { status: "DONE", decidedBy: "gorgias" } });
  });
  it("a task the app closed leaves one note on its ticket", async () => {
    db.tasks = [returnTask({ kind: "LOST_PARCEL", status: "DONE", decision: "Livré le 15.12", decidedBy: "suivi-colis", details: { gorgiasTicketId: 88 } })];
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: g.deps });
    const note = g.calls.find((c) => c.path === "/tickets/88/messages")!;
    expect(note.body.body_text).toMatch(/Livré le 15.12/);
    expect(note.body.external_id).toBe("savtask:t1:clos");
    expect(r.notes).toHaveLength(1);
    expect(db.updates[0].data.details.gorgiasClosedNoted).toBe(true);
  });
  it("a late order served from our stock takes the customer's e-mail from the shop", async () => {
    const links = await import("../gorgiasLinks");
    const today = await import("../today");
    vi.mocked(links.customerEmailForOrder).mockResolvedValueOnce(null);
    vi.mocked(links.shopifyOrderEmail).mockResolvedValueOnce("stock@example.com");
    vi.mocked(today.lateUnits).mockResolvedValueOnce([
      { id: "u1", channel: "SHOPIFY", orderName: "#8300", orderRef: "#8300", productName: "Jordan 4", sizeLabel: "43", text: "Promesse dépassée.", stateLabel: "en stock", express: false, orderedAt: "2026-12-01T10:00:00Z", ageDays: 14 },
    ] as any);
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: g.deps });
    const post = g.calls.find((c) => c.method === "POST" && c.path === "/tickets")!;
    expect(post.body.external_id).toBe("sav-retard:#8300");
    expect(post.body.customer).toEqual({ email: "stock@example.com" });
    expect(r.skipped).toHaveLength(0);
  });
  it("writes nothing when the SAV actions switch is off", async () => {
    db.tasks = [returnTask()];
    const g = fakeGorgias();
    const r = await runSavGorgiasPass({ apply: true, now: NOW, paceMs: 0, deps: { ...g.deps, env: { ...ENV, SAV_ACTIONS_ENABLED: "" } } });
    expect(r.errors[0]).toMatch(/SAV_ACTIONS_ENABLED/);
    expect(g.calls).toHaveLength(0);
  });
});

describe("Théo's answer", () => {
  it("goes on the ticket the question came from, and reopens it", async () => {
    const g = fakeGorgias();
    const res = await noteOwnerAnswer({ id: "r1", text: "Geste de 40 CHF ? (ticket Gorgias 321)", status: "APPROVED", answer: "Oui", orderName: "#8101", amount: 40 }, g.deps);
    expect(res).toBeNull();
    const note = g.calls.find((c) => c.path === "/tickets/321/messages")!;
    expect(note.body.body_text).toMatch(/^Accord de Théo \(jusqu'à 40.00 CHF\) pour #8101/);
    expect(note.body.body_text).not.toMatch(/ticket Gorgias/);
    expect(g.calls.find((c) => c.method === "PUT")!.body).toEqual({ status: "open" });
  });
  it("does nothing for a question asked outside Gorgias", async () => {
    const g = fakeGorgias();
    expect(await noteOwnerAnswer({ id: "r2", text: "Question depuis la fiche", status: "REFUSED", answer: "Non", orderName: "#1", amount: null }, g.deps)).toBeNull();
    expect(g.calls).toHaveLength(0);
  });
});
