import { describe, expect, it, vi } from "vitest";
import type { LostParcelFacts, LostParcelTaskRef } from "@/lib/sav/tasks";
import type { CarrierRead } from "./carrier";
import type { WatchedParcel } from "./parcels";
import { factsOf, judge, parcelFromTask, pushText, runLostParcelScan, scanConfigFromEnv, type ScanConfig, type ScanDeps } from "./scan";

const now = new Date("2026-12-10T08:30:00Z"); // Thursday
const cfg: ScanConfig = { threshold: 3, windowDays: 21, maxReads: 600, concurrency: 2, breakAfter: 3, push: true };

const parcel = (key: string, shippedIso: string, over: Partial<WatchedParcel> = {}): WatchedParcel => ({
  key,
  channel: "SHOPIFY",
  orderName: `#${key.slice(-4)}`,
  orderRef: `#${key.slice(-4)}`,
  trackingNumber: key,
  trackingUrl: `https://www.post.ch/swisspost-tracking?formattedParcelCodes=${key}`,
  carrier: "Poste suisse",
  shippedAt: new Date(shippedIso),
  mailpieceIds: [key],
  ...over,
});

const reading = (status: string | null, lastScanIso: string | null, text: string | null = "Tri"): CarrierRead => ({
  ok: true,
  key: "k",
  mailpieceKey: "abc-123",
  status,
  statusText: status === "DELIVERED" ? "Distribué" : null,
  lastScanAt: lastScanIso ? new Date(lastScanIso) : null,
  lastScanText: lastScanIso ? text : null,
});

const refused: CarrierRead = { ok: false, reason: "KEY_REJECTED", message: "La Poste refuse le numéro de suivi (HTTP 400 : MailpieceKey decode failed)" };

const taskRef = (key: string, status: LostParcelTaskRef["status"], parcelOver: Partial<LostParcelFacts> = {}): LostParcelTaskRef => ({
  id: `task-${key}`,
  status,
  orderName: `#${key.slice(-4)}`,
  channel: "SHOPIFY",
  orderRef: `#${key.slice(-4)}`,
  parcel: {
    key,
    carrier: "Poste suisse",
    trackingNumber: key,
    trackingUrl: "u",
    shippedAt: "2026-12-01T10:00:00.000Z",
    lastScanAt: "2026-12-02T10:00:00.000Z",
    lastScanText: "Tri",
    carrierStatus: "ON_GOING_DELIVERY",
    carrierStatusText: null,
    businessDays: 3,
    threshold: 3,
    checkedAt: "2026-12-07T07:30:00.000Z",
    movedAt: null,
    ...parcelOver,
  },
});

function deps(parcels: WatchedParcel[], reads: Record<string, CarrierRead>, tasks: LostParcelTaskRef[] = [], over: Partial<ScanDeps> = {}) {
  const d = {
    now,
    cfg,
    dryRun: false,
    listParcels: vi.fn(async () => ({ parcels, warnings: [] as string[] })),
    tasksByKey: vi.fn(async () => new Map(tasks.map((t) => [t.parcel.key, t]))),
    read: vi.fn(async (p: WatchedParcel) => reads[p.key] ?? refused),
    openTask: vi.fn(async (p: WatchedParcel) => ({ created: !tasks.some((t) => t.parcel.key === p.key) })),
    refreshTask: vi.fn(async () => true),
    closeTask: vi.fn(async () => true),
    push: vi.fn(async () => true),
    ...over,
  };
  return d;
}

describe("one pass of the parcel watch", () => {
  it("opens one task for a parcel silent for 3 business days and pushes it once", async () => {
    const d = deps([parcel("996000000000001111", "2026-12-04T10:00:00Z")], { "996000000000001111": reading("ON_GOING_DELIVERY", "2026-12-07T09:00:00Z", "Arrivée au centre colis") });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ watched: 1, due: 1, checked: 1, stuck: 1, opened: 1, pushed: 1, unreadable: 0 });
    expect(d.openTask).toHaveBeenCalledTimes(1);
    const facts = vi.mocked(d.openTask).mock.calls[0][1];
    expect(facts).toMatchObject({ key: "996000000000001111", businessDays: 3, threshold: 3, lastScanAt: "2026-12-07T09:00:00.000Z", lastScanText: "Arrivée au centre colis", movedAt: null });
    expect(d.push).toHaveBeenCalledTimes(1);
  });

  it("refreshes the open task of a parcel still silent, without a second push", async () => {
    const key = "996000000000002222";
    const d = deps([parcel(key, "2026-12-01T10:00:00Z")], { [key]: reading("ON_GOING_DELIVERY", "2026-12-02T10:00:00Z") }, [taskRef(key, "OPEN")]);
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ stuck: 1, opened: 0, refreshed: 1, pushed: 0 });
    expect(d.push).not.toHaveBeenCalled();
  });

  it("never reads again nor reopens a parcel whose task was decided", async () => {
    const key = "996000000000003333";
    const d = deps([parcel(key, "2026-12-01T10:00:00Z")], {}, [taskRef(key, "DISMISSED")]);
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ handled: 1, due: 0, checked: 0 });
    expect(d.read).not.toHaveBeenCalled();
    expect(d.openTask).not.toHaveBeenCalled();
  });

  it("does not ask the carrier about a parcel sent less than 3 business days ago", async () => {
    const d = deps([parcel("996000000000004444", "2026-12-08T10:00:00Z")], {});
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ watched: 1, due: 0 });
    expect(d.read).not.toHaveBeenCalled();
  });

  it("leaves a moving parcel alone and flags one the carrier never scanned", async () => {
    const d = deps(
      [parcel("996000000000005555", "2026-12-03T10:00:00Z"), parcel("996000000000006666", "2026-12-03T10:00:00Z")],
      { "996000000000005555": reading("ON_GOING_DELIVERY", "2026-12-09T18:00:00Z"), "996000000000006666": reading("NOT_YET_SENT", null) }
    );
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 2, stuck: 1, opened: 1 });
    expect(vi.mocked(d.openTask).mock.calls[0][0].key).toBe("996000000000006666");
    expect(vi.mocked(d.openTask).mock.calls[0][1]).toMatchObject({ lastScanAt: null, businessDays: 5 });
  });

  it("closes the open task by itself when the carrier says delivered", async () => {
    const key = "996000000000007777";
    const d = deps([parcel(key, "2026-12-01T10:00:00Z")], { [key]: reading("DELIVERED", null) }, [taskRef(key, "OPEN")]);
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ closed: 1, stuck: 0 });
    expect(d.closeTask).toHaveBeenCalledWith(`task-${key}`, expect.stringContaining("Livré selon La Poste"));
  });

  it("tells the open task when the parcel moves again", async () => {
    const key = "996000000000008888";
    const d = deps([parcel(key, "2026-12-01T10:00:00Z")], { [key]: reading("ON_GOING_DELIVERY", "2026-12-09T16:00:00Z", "Distribution") }, [taskRef(key, "OPEN")]);
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ refreshed: 1, stuck: 0 });
    expect(d.refreshTask).toHaveBeenCalledWith(`task-${key}`, expect.objectContaining({ movedAt: "2026-12-09T16:00:00.000Z", lastScanText: "Distribution" }));
  });

  it("keeps following the parcel of an open task sent before the window", async () => {
    const key = "996000000000009999";
    const d = deps([], { [key]: reading("ON_GOING_DELIVERY", "2026-11-10T10:00:00Z") }, [taskRef(key, "OPEN", { shippedAt: "2026-11-09T10:00:00.000Z" })]);
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ watched: 1, due: 1, stuck: 1, refreshed: 1 });
  });

  it("raises nothing on refused keys and stops asking after the same refusal on every parcel", async () => {
    const parcels = Array.from({ length: 10 }, (_, i) => parcel(`99600000000001000${i}`, "2026-12-01T10:00:00Z"));
    const d = deps(parcels, {}, [], { cfg: { ...cfg, concurrency: 1 } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ due: 10, checked: 0, unreadable: 10, stuck: 0, opened: 0, stoppedEarly: true });
    expect(s.failures).toEqual({ KEY_REJECTED: 3 });
    expect(s.firstError).toContain("MailpieceKey decode failed");
    expect(d.read).toHaveBeenCalledTimes(3);
    expect(d.openTask).not.toHaveBeenCalled();
  });

  it("raises nothing and stops asking when every answer comes without a status", async () => {
    const noStatus: CarrierRead = { ok: false, reason: "NO_STATUS", message: "réponse de La Poste sans statut du colis (HTTP 200)" };
    const parcels = Array.from({ length: 6 }, (_, i) => parcel(`99600000000001100${i}`, "2026-12-01T10:00:00Z"));
    const d = deps(parcels, Object.fromEntries(parcels.map((p) => [p.key, noStatus])), [], { cfg: { ...cfg, concurrency: 1 } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 0, unreadable: 6, stuck: 0, opened: 0, stoppedEarly: true });
    expect(s.failures).toEqual({ NO_STATUS: 3 });
    expect(d.openTask).not.toHaveBeenCalled();
  });

  it("stops asking when Swiss Post knows none of our parcels, never for parcels without a number", async () => {
    const unknown: CarrierRead = { ok: false, reason: "NOT_FOUND", message: "colis inconnu de La Poste (991234561234567890, HTTP 404)" };
    const noNumber: CarrierRead = { ok: false, reason: "NO_NUMBER", message: "aucun numéro de colis La Poste" };
    const parcels = Array.from({ length: 6 }, (_, i) => parcel(`99600000000001200${i}`, "2026-12-01T10:00:00Z"));
    const d = deps(parcels, Object.fromEntries(parcels.map((p) => [p.key, unknown])), [], { cfg: { ...cfg, concurrency: 1 } });
    expect(await runLostParcelScan(d)).toMatchObject({ checked: 0, unreadable: 6, stoppedEarly: true, failures: { NOT_FOUND: 3 } });
    const n = deps(parcels, Object.fromEntries(parcels.map((p) => [p.key, noNumber])), [], { cfg: { ...cfg, concurrency: 1 } });
    expect(await runLostParcelScan(n)).toMatchObject({ checked: 0, unreadable: 6, stoppedEarly: false, failures: { NO_NUMBER: 6 } });
    expect(n.read).toHaveBeenCalledTimes(6);
  });

  it("does not stop when some parcels are read", async () => {
    const ok = parcel("996000000000020000", "2026-12-01T10:00:00Z");
    const bad = Array.from({ length: 5 }, (_, i) => parcel(`99600000000002100${i}`, "2026-12-01T10:00:00Z"));
    const d = deps([ok, ...bad], { [ok.key]: reading("DELIVERED", null) }, [], { cfg: { ...cfg, concurrency: 1 } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 1, unreadable: 5, stoppedEarly: false });
    expect(d.read).toHaveBeenCalledTimes(6);
  });

  it("writes nothing in a dry run", async () => {
    const key = "996000000000030000";
    const d = deps([parcel(key, "2026-12-01T10:00:00Z"), parcel("996000000000030001", "2026-12-01T10:00:00Z")], { [key]: reading("ON_GOING_DELIVERY", "2026-12-02T10:00:00Z"), "996000000000030001": reading("DELIVERED", null) }, [taskRef("996000000000030001", "OPEN")], { dryRun: true });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ stuck: 1, opened: 0, closed: 0, dryRun: true });
    expect(d.openTask).not.toHaveBeenCalled();
    expect(d.closeTask).not.toHaveBeenCalled();
    expect(d.refreshTask).not.toHaveBeenCalled();
    expect(d.push).not.toHaveBeenCalled();
  });

  it("reads at most LOST_PARCEL_MAX parcels, open tasks first", async () => {
    const key = "996000000000040000";
    const parcels = [parcel("996000000000040001", "2026-12-04T10:00:00Z"), parcel("996000000000040002", "2026-12-03T10:00:00Z"), parcel(key, "2026-12-01T10:00:00Z")];
    const d = deps(parcels, {}, [taskRef(key, "OPEN")], { cfg: { ...cfg, maxReads: 1, breakAfter: 99 } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ due: 3, overCap: 2 });
    expect(vi.mocked(d.read).mock.calls[0][0].key).toBe(key);
  });

  it("does not push when pushes are off", async () => {
    const d = deps([parcel("996000000000050000", "2026-12-01T10:00:00Z")], { "996000000000050000": reading(null, null) }, [], { cfg: { ...cfg, push: false } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ opened: 1, pushed: 0 });
    expect(d.push).not.toHaveBeenCalled();
  });
});

describe("pure pieces", () => {
  it("measures the silence from the departure when the only scan is older (label pre-advice)", () => {
    const p = parcel("996000000000060000", "2026-12-07T10:00:00Z");
    const f = factsOf(p, { ok: true, key: "k", mailpieceKey: "abc-123", status: "NOT_YET_SENT", statusText: null, lastScanAt: new Date("2026-12-07T08:00:00Z"), lastScanText: "Annonce électronique" }, now, 3);
    expect(f.businessDays).toBe(3);
  });

  it("judges each status", () => {
    const base = factsOf(parcel("k", "2026-12-01T10:00:00Z"), { ok: true, key: "k", mailpieceKey: "abc-123", status: "ON_GOING_DELIVERY", statusText: null, lastScanAt: new Date("2026-12-09T10:00:00Z"), lastScanText: null }, now, 3);
    expect(judge({ ...base, carrierStatus: "DELIVERED" }, undefined, 3).outcome).toBe("DELIVERED");
    expect(judge({ ...base, carrierStatus: "WAITING_FOR_PICKUP" }, undefined, 3).outcome).toBe("FOUND");
    expect(judge({ ...base, businessDays: 3 }, undefined, 3).outcome).toBe("STUCK");
    expect(judge(base, undefined, 3)).toEqual({ outcome: "MOVING", movedAt: null });
  });

  it("rebuilds the parcel of an open task", () => {
    const p = parcelFromTask(taskRef("996000000000070000", "OPEN"));
    expect(p).toMatchObject({ key: "996000000000070000", channel: "SHOPIFY", orderName: "#0000", mailpieceIds: ["996000000000070000"] });
    expect(parcelFromTask({ ...taskRef("x", "OPEN"), parcel: { ...taskRef("x", "OPEN").parcel, shippedAt: "nope" } })).toBeNull();
  });

  it("writes a push a phone can show", () => {
    const p = parcel("996000000000080000", "2026-12-04T10:00:00Z", { orderName: "#8101" });
    const f = factsOf(p, { ok: true, key: "k", mailpieceKey: "abc-123", status: "ON_GOING_DELIVERY", statusText: null, lastScanAt: new Date("2026-12-07T09:00:00Z"), lastScanText: "Tri" }, now, 3);
    expect(pushText(p, f)).toEqual({
      title: "Colis bloqué #8101",
      message: "Aucun scan Poste suisse depuis 3 jours ouvrés (dernier le 07.12 : Tri). Suivi 996000000000080000. Tâche ouverte dans SAV, Aujourd'hui.",
    });
    const never = factsOf(p, { ok: true, key: "k", mailpieceKey: "abc-123", status: "NOT_YET_SENT", statusText: null, lastScanAt: null, lastScanText: null }, now, 3);
    expect(pushText(p, never).message).toContain("Jamais scanné par Poste suisse depuis le départ le 04.12");
  });

  it("reads its knobs from the environment", () => {
    expect(scanConfigFromEnv({})).toEqual({ threshold: 3, windowDays: 21, maxReads: 600, concurrency: 4, breakAfter: 12, push: true });
    expect(scanConfigFromEnv({ LOST_PARCEL_BUSINESS_DAYS: "2", LOST_PARCEL_WINDOW_DAYS: "14", LOST_PARCEL_MAX: "50", LOST_PARCEL_CONCURRENCY: "99", LOST_PARCEL_NTFY: "0" })).toEqual({
      threshold: 2,
      windowDays: 14,
      maxReads: 50,
      concurrency: 4,
      breakAfter: 12,
      push: false,
    });
  });
});
