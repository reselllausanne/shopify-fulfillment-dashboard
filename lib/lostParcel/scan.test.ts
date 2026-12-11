import { describe, expect, it, vi } from "vitest";
import type { LostParcelFacts, LostParcelTaskRef } from "@/lib/sav/tasks";
import type { CarrierRead } from "./carrier";
import type { WatchedParcel } from "./parcels";
import {
  carriedState,
  emptyMemory,
  factsOf,
  judge,
  keptMemory,
  memoryIndex,
  memorySize,
  parcelFromTask,
  pushText,
  runLostParcelScan,
  scanConfigFromEnv,
  stopWithoutAsking,
  type ParcelMemory,
  type ScanConfig,
  type ScanDeps,
} from "./scan";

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
    saveFinalStatus: vi.fn(async (_p: WatchedParcel, _status: string) => true),
    push: vi.fn(async () => true),
    clock: () => now,
    ...over,
  };
  return d;
}

const sortedIndex = (m: ParcelMemory) => [...memoryIndex(m)].sort((a, b) => a[0].localeCompare(b[0]));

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
    // The reading that closed it stays on the task: reopened by hand, its parcel is not asked again (rule 1 below).
    expect(d.closeTask).toHaveBeenCalledWith(`task-${key}`, expect.stringContaining("Livré selon La Poste"), expect.objectContaining({ key, carrierStatus: "DELIVERED" }));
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
    expect(d.saveFinalStatus).not.toHaveBeenCalled();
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

describe("fair use, rule 1: a parcel delivered or returned is never asked again", () => {
  it("keeps a delivered Galaxus parcel in the memory, and the next pass does not ask", async () => {
    const key = "996000000000100001";
    const p = parcel(key, "2026-12-01T10:00:00Z", { channel: "GALAXUS_DIRECT" });
    const first = deps([p], { [key]: reading("DELIVERED", null) });
    const s1 = await runLostParcelScan(first);
    expect(s1).toMatchObject({ checked: 1, savedFinal: 1, skippedFinal: 0 });
    expect(s1.memory.final).toEqual({ "2026-12-10": [key] });
    expect(first.saveFinalStatus).not.toHaveBeenCalled();

    const next = deps([p], {}, [], { now: new Date("2026-12-10T14:30:00Z"), previous: carriedState(s1) });
    const s2 = await runLostParcelScan(next);
    expect(next.read).not.toHaveBeenCalled();
    expect(s2).toMatchObject({ skippedFinal: 1, due: 0, checked: 0 });
    expect(s2.memory.final).toEqual({ "2026-12-10": [key] });
  });

  it("keeps a delivered or returned Shopify parcel on its fulfillment records, not in the memory", async () => {
    const a = parcel("996000000000100002", "2026-12-01T10:00:00Z", { recordIds: ["rec-a"] });
    const b = parcel("996000000000100003", "2026-12-01T10:00:00Z", { recordIds: ["rec-b"] });
    const d = deps([a, b], { [a.key]: reading("DELIVERED", null), [b.key]: reading("RETURNED", null) });
    const s = await runLostParcelScan(d);
    expect(d.saveFinalStatus).toHaveBeenCalledWith(a, "DELIVERED");
    expect(d.saveFinalStatus).toHaveBeenCalledWith(b, "RETURNED");
    expect(s).toMatchObject({ savedFinal: 2 });
    expect(memorySize(s.memory)).toBe(0);
  });

  it("falls back to the memory when the Shopify record cannot keep it", async () => {
    const a = parcel("996000000000100004", "2026-12-01T10:00:00Z", { recordIds: ["rec-gone"] });
    const b = parcel("996000000000100005", "2026-12-01T10:00:00Z", { recordIds: ["rec-b"] });
    const saveFinalStatus = vi.fn(async (p: WatchedParcel) => {
      if (p.key === b.key) throw new Error("database down");
      return false;
    });
    const s = await runLostParcelScan(deps([a, b], { [a.key]: reading("DELIVERED", null), [b.key]: reading("DELIVERED", null) }, [], { saveFinalStatus }));
    expect(sortedIndex(s.memory)).toEqual([
      [a.key, "final"],
      [b.key, "final"],
    ]);
    expect(s.warnings.join(" ")).toContain("database down");
  });

  it("in a dry run, writes no record and keeps the memory in the summary only", async () => {
    const a = parcel("996000000000100006", "2026-12-01T10:00:00Z", { recordIds: ["rec-a"] });
    const d = deps([a], { [a.key]: reading("DELIVERED", null) }, [], { dryRun: true });
    const s = await runLostParcelScan(d);
    expect(d.saveFinalStatus).not.toHaveBeenCalled();
    expect(memoryIndex(s.memory).get(a.key)).toBe("final");
  });

  it("never asks about the parcel of an open task that already says delivered or returned (a task reopened by hand)", async () => {
    const a = "996000000000100007";
    const b = "996000000000100008";
    const d = deps([parcel(a, "2026-12-01T10:00:00Z"), parcel(b, "2026-12-01T10:00:00Z")], {}, [taskRef(a, "OPEN", { carrierStatus: "DELIVERED" }), taskRef(b, "OPEN", { carrierStatus: "RETURNED" })]);
    const s = await runLostParcelScan(d);
    expect(d.read).not.toHaveBeenCalled();
    expect(s).toMatchObject({ skippedFinal: 2, due: 0 });
  });

  it("keeps no final status while the open task could not be closed: the next pass asks once more and closes it", async () => {
    const key = "996000000000100009";
    const p = parcel(key, "2026-12-01T10:00:00Z", { channel: "GALAXUS_DIRECT" });
    const d = deps([p], { [key]: reading("DELIVERED", null) }, [taskRef(key, "OPEN")], {
      closeTask: vi.fn(async () => {
        throw new Error("database down");
      }),
    });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 1, closed: 0, savedFinal: 0 });
    expect(memorySize(s.memory)).toBe(0);
    expect(d.saveFinalStatus).not.toHaveBeenCalled();
    expect(s.warnings.join(" ")).toContain("database down");

    const next = deps([p], { [key]: reading("DELIVERED", null) }, [taskRef(key, "OPEN")], { now: new Date("2026-12-10T14:30:00Z"), previous: carriedState(s) });
    expect(await runLostParcelScan(next)).toMatchObject({ checked: 1, closed: 1, savedFinal: 1 });
  });
});

describe("fair use, rule 2: no request after 10 days without news", () => {
  it("stops asking about the parcel of an open task silent for 10 days: no request, the task stays open and says so", async () => {
    const key = "996000000000200001";
    const task = taskRef(key, "OPEN", { shippedAt: "2026-11-27T10:00:00.000Z", lastScanAt: "2026-11-29T10:00:00.000Z" });
    const d = deps([parcel(key, "2026-11-27T10:00:00Z")], { [key]: reading("ON_GOING_DELIVERY", "2026-11-29T10:00:00Z") }, [task]);
    const s = await runLostParcelScan(d);
    expect(d.read).not.toHaveBeenCalled();
    expect(s).toMatchObject({ skippedSilent: 1, trackingStopped: 1, due: 0, checked: 0 });
    expect(d.refreshTask).toHaveBeenCalledWith(`task-${key}`, expect.objectContaining({ trackingStoppedAt: now.toISOString(), lastScanAt: "2026-11-29T10:00:00.000Z", businessDays: 9 }));
    expect(d.closeTask).not.toHaveBeenCalled();

    // The next pass: the task says it, nothing is asked nor written.
    const next = deps([parcel(key, "2026-11-27T10:00:00Z")], {}, [taskRef(key, "OPEN", { ...task.parcel, trackingStoppedAt: now.toISOString() })]);
    expect(await runLostParcelScan(next)).toMatchObject({ skippedSilent: 1, trackingStopped: 0 });
    expect(next.read).not.toHaveBeenCalled();
    expect(next.refreshTask).not.toHaveBeenCalled();
  });

  it("writes no task in a dry run, and still asks nothing", async () => {
    const key = "996000000000200006";
    const task = taskRef(key, "OPEN", { shippedAt: "2026-11-27T10:00:00.000Z", lastScanAt: "2026-11-29T10:00:00.000Z" });
    const d = deps([parcel(key, "2026-11-27T10:00:00Z")], {}, [task], { dryRun: true });
    expect(await runLostParcelScan(d)).toMatchObject({ skippedSilent: 1, trackingStopped: 1 });
    expect(d.read).not.toHaveBeenCalled();
    expect(d.refreshTask).not.toHaveBeenCalled();
  });

  it("opens the task of a parcel first read after 10 days without news already stopped", async () => {
    const key = "996000000000200002";
    const d = deps([parcel(key, "2026-11-25T10:00:00Z", { channel: "GALAXUS_DIRECT" })], { [key]: reading("ON_GOING_DELIVERY", "2026-11-28T10:00:00Z") });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ stuck: 1, opened: 1, trackingStopped: 1 });
    expect(vi.mocked(d.openTask).mock.calls[0][1]).toMatchObject({ trackingStoppedAt: now.toISOString() });
    // The open task carries the stop: nothing in the memory.
    expect(memorySize(s.memory)).toBe(0);
  });

  it("asks once more next pass when the task cannot be written, rather than never telling the stuck parcel", async () => {
    const key = "996000000000200007";
    const p = parcel(key, "2026-11-25T10:00:00Z");
    const silent = { [key]: reading("ON_GOING_DELIVERY", "2026-11-28T10:00:00Z") };
    const d = deps([p], silent, [], {
      openTask: vi.fn(async () => {
        throw new Error("database down");
      }),
    });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 1, stuck: 1, opened: 0, trackingStopped: 0 });
    expect(memorySize(s.memory)).toBe(0);
    expect(s.warnings.join(" ")).toContain("database down");

    const next = deps([p], silent, [], { now: new Date("2026-12-10T14:30:00Z"), previous: carriedState(s) });
    expect(await runLostParcelScan(next)).toMatchObject({ checked: 1, opened: 1, trackingStopped: 1 });
    expect(vi.mocked(next.openTask).mock.calls[0][1]).toMatchObject({ trackingStoppedAt: "2026-12-10T14:30:00.000Z" });
  });

  it("calls a parcel silent for 10 days stuck even when the threshold is higher, so that a task says it before the stop", async () => {
    const key = "996000000000200003";
    const d = deps([parcel(key, "2026-11-20T10:00:00Z")], { [key]: reading("ON_GOING_DELIVERY", "2026-11-29T20:00:00Z") }, [], { cfg: { ...cfg, threshold: 10 } });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 1, stuck: 1, opened: 1, trackingStopped: 1 });
    expect(vi.mocked(d.openTask).mock.calls[0][1]).toMatchObject({ businessDays: 9, trackingStoppedAt: now.toISOString() });
  });

  it("keeps in the memory a parcel waiting at a post office for 10 days without a task, and asks no more", async () => {
    const key = "996000000000200004";
    const p = parcel(key, "2026-11-29T10:00:00Z", { channel: "DECATHLON" });
    const d = deps([p], { [key]: reading("WAITING_FOR_PICKUP", null) });
    const s = await runLostParcelScan(d);
    expect(s).toMatchObject({ checked: 1, stuck: 0, opened: 0, trackingStopped: 1 });
    expect(memoryIndex(s.memory).get(key)).toBe("silent");
    const next = deps([p], {}, [], { previous: carriedState(s) });
    expect(await runLostParcelScan(next)).toMatchObject({ skippedSilent: 1, due: 0 });
    expect(next.read).not.toHaveBeenCalled();
  });

  it("counts the 10 days of a parcel found at a post office from the first time it was seen there", async () => {
    const key = "996000000000200005";
    const seen = taskRef(key, "OPEN", { shippedAt: "2026-11-20T10:00:00.000Z", lastScanAt: null, carrierStatus: "WAITING_FOR_PICKUP", movedAt: "2026-12-02T07:30:00.000Z" });
    const d = deps([parcel(key, "2026-11-20T10:00:00Z")], { [key]: reading("WAITING_FOR_PICKUP", null) }, [seen]);
    expect(await runLostParcelScan(d)).toMatchObject({ checked: 1, refreshed: 1, trackingStopped: 0 });
    expect(d.refreshTask).toHaveBeenCalledWith(`task-${key}`, expect.objectContaining({ movedAt: "2026-12-02T07:30:00.000Z" }));
    expect(vi.mocked(d.refreshTask).mock.calls[0][1].trackingStoppedAt).toBeUndefined();

    // Read again at the pass of the day before, still waiting there.
    const readYesterday = taskRef(key, "OPEN", { ...seen.parcel, checkedAt: "2026-12-11T14:30:00.000Z" });
    const later = deps([parcel(key, "2026-11-20T10:00:00Z")], {}, [readYesterday], { now: new Date("2026-12-12T08:30:00Z") });
    expect(await runLostParcelScan(later)).toMatchObject({ skippedSilent: 1, trackingStopped: 1 });
    expect(later.read).not.toHaveBeenCalled();
    expect(later.refreshTask).toHaveBeenCalledWith(`task-${key}`, expect.objectContaining({ trackingStoppedAt: "2026-12-12T08:30:00.000Z" }));
  });

  it("reads once more an open task whose last reading is old (a pause after a 429, a refused access), never stopping it on what it did not see", async () => {
    const key = "996000000000200008";
    const p = parcel(key, "2026-11-27T10:00:00Z", { channel: "GALAXUS_DIRECT" });
    // Opened on 01.12 and read for the last time that day; then Swiss Post asked to wait.
    const stale = taskRef(key, "OPEN", { shippedAt: "2026-11-27T10:00:00.000Z", lastScanAt: "2026-11-28T10:00:00.000Z", checkedAt: "2026-12-01T07:30:00.000Z" });
    const paused = deps([p], {}, [stale], { now: new Date("2026-12-09T07:30:00Z"), previous: { memory: null, pausedUntil: "2026-12-09T12:00:00.000Z" } });
    expect(await runLostParcelScan(paused)).toMatchObject({ skippedSilent: 0, trackingStopped: 0, notAsked: 1 });
    expect(paused.read).not.toHaveBeenCalled();
    expect(paused.refreshTask).not.toHaveBeenCalled();

    // The pause over: delivered meanwhile, the task closes by itself instead of saying the tracking stopped.
    const after = deps([p], { [key]: reading("DELIVERED", null) }, [stale]);
    expect(await runLostParcelScan(after)).toMatchObject({ checked: 1, closed: 1, skippedSilent: 0, trackingStopped: 0 });

    // Still silent: this reading is the last one, and the task says so with the facts just read.
    const silent = deps([p], { [key]: reading("ON_GOING_DELIVERY", "2026-11-28T10:00:00Z") }, [stale]);
    expect(await runLostParcelScan(silent)).toMatchObject({ checked: 1, refreshed: 1, trackingStopped: 1 });
    expect(vi.mocked(silent.openTask).mock.calls[0][1]).toMatchObject({ checkedAt: now.toISOString(), trackingStoppedAt: now.toISOString() });
  });

  it("still stops without a request, a week past its 10 days, the task of a parcel Swiss Post no longer answers for", async () => {
    const key = "996000000000200009";
    // Silent since 23.11; every reading of this parcel since 25.11 failed.
    const unanswered = taskRef(key, "OPEN", { shippedAt: "2026-11-20T10:00:00.000Z", lastScanAt: "2026-11-23T08:30:00.000Z", checkedAt: "2026-11-25T08:30:00.000Z" });
    const d = deps([parcel(key, "2026-11-20T10:00:00Z")], {}, [unanswered]);
    expect(await runLostParcelScan(d)).toMatchObject({ skippedSilent: 1, trackingStopped: 1, due: 0 });
    expect(d.read).not.toHaveBeenCalled();
    expect(d.refreshTask).toHaveBeenCalledWith(`task-${key}`, expect.objectContaining({ trackingStoppedAt: now.toISOString(), checkedAt: "2026-11-25T08:30:00.000Z" }));
  });
});

describe("fair use, rule 3: a 429 stops the whole pass", () => {
  const limited = (retryAfter: string | null): CarrierRead => ({ ok: false, reason: "RATE_LIMITED", message: "La Poste demande de ralentir (trop de requêtes) (HTTP 429)", retryAfter });
  const moving = reading("ON_GOING_DELIVERY", "2026-12-09T10:00:00Z");

  it("asks nothing more after a 429, and no pass asks before the time of its Retry-After", async () => {
    const parcels = Array.from({ length: 5 }, (_, i) => parcel(`99600000000030000${i}`, "2026-12-01T10:00:00Z"));
    const at429 = new Date("2026-12-10T08:31:00Z");
    const d = deps(parcels, { [parcels[0].key]: moving, [parcels[1].key]: limited("600") }, [], { cfg: { ...cfg, concurrency: 1 }, clock: () => at429 });
    const s = await runLostParcelScan(d);
    expect(d.read).toHaveBeenCalledTimes(2);
    expect(s).toMatchObject({ checked: 1, unreadable: 4, notAsked: 3, stoppedEarly: true, failures: { RATE_LIMITED: 1 } });
    expect(s.rateLimited).toEqual({ at: at429.toISOString(), retryAfter: "600", until: "2026-12-10T08:41:00.000Z" });

    // A pass before that time asks nothing.
    const early = deps(parcels, {}, [], { now: new Date("2026-12-10T08:35:00Z"), previous: carriedState(s) });
    const e = await runLostParcelScan(early);
    expect(early.read).not.toHaveBeenCalled();
    expect(e).toMatchObject({ pausedUntil: "2026-12-10T08:41:00.000Z", notAsked: 5, checked: 0, rateLimited: null, stoppedEarly: true });
    // The pause is handed on until it is over, then the parcels are asked again.
    expect(carriedState(e).pausedUntil).toBe("2026-12-10T08:41:00.000Z");
    const after = deps(parcels, Object.fromEntries(parcels.map((p) => [p.key, moving])), [], { now: new Date("2026-12-10T08:42:00Z"), previous: carriedState(e) });
    expect(await runLostParcelScan(after)).toMatchObject({ checked: 5, pausedUntil: null });
    expect(after.read).toHaveBeenCalledTimes(5);
  });

  it("pauses an hour when the 429 comes without a Retry-After", async () => {
    const p = parcel("996000000000310000", "2026-12-01T10:00:00Z");
    const s = await runLostParcelScan(deps([p], { [p.key]: limited(null) }));
    expect(s.rateLimited).toEqual({ at: now.toISOString(), retryAfter: null, until: "2026-12-10T09:30:00.000Z" });
  });

  it("keeps the latest time when reads already in flight meet a 429 too", async () => {
    const a = parcel("996000000000320001", "2026-12-01T10:00:00Z");
    const b = parcel("996000000000320002", "2026-12-01T10:00:00Z");
    const s = await runLostParcelScan(deps([a, b], { [a.key]: limited("60"), [b.key]: limited("900") }, [], { cfg: { ...cfg, concurrency: 2 } }));
    expect(s.rateLimited?.until).toBe("2026-12-10T08:45:00.000Z");
    expect(s.failures).toEqual({ RATE_LIMITED: 2 });
  });
});

describe("the memory handed from pass to pass", () => {
  it("keeps the days still in the window, drops older days and anything malformed", () => {
    const raw = { final: { "2026-12-09": ["A", "A", "", 3], "2026-11-10": ["OLD"], nope: ["X"] }, silent: { "2026-12-01": ["B"] }, other: { "2026-12-09": ["C"] } };
    expect(keptMemory(raw, now, 21)).toEqual({ final: { "2026-12-09": ["A"] }, silent: { "2026-12-01": ["B"] } });
    expect(keptMemory(null, now, 21)).toEqual(emptyMemory());
    expect(keptMemory({ final: [], silent: "x" }, now, 21)).toEqual(emptyMemory());
  });

  it("takes the memory and the pause of the last pass, an old run log without them included", () => {
    expect(carriedState(null)).toEqual({ memory: null, pausedUntil: null });
    expect(carriedState({ checked: 3 })).toEqual({ memory: null, pausedUntil: null });
    const m: ParcelMemory = { final: { "2026-12-09": ["A"] }, silent: {} };
    expect(carriedState({ memory: m, rateLimited: { at: "x", retryAfter: "60", until: "2026-12-10T09:00:00.000Z" }, pausedUntil: null })).toEqual({ memory: m, pausedUntil: "2026-12-10T09:00:00.000Z" });
  });

  it("keeps a day as long as the window of the pass, 21 days at least", async () => {
    const s = await runLostParcelScan(deps([], {}, [], { previous: { memory: { final: { "2026-11-18": ["A"], "2026-11-20": ["B"] }, silent: {} }, pausedUntil: null } }));
    expect(sortedIndex(s.memory)).toEqual([["B", "final"]]);
    const wide = await runLostParcelScan(deps([], {}, [], { cfg: { ...cfg, windowDays: 30 }, previous: { memory: { final: { "2026-11-18": ["A"] }, silent: {} }, pausedUntil: null } }));
    expect(sortedIndex(wide.memory)).toEqual([["A", "final"]]);
  });
});

describe("pure pieces", () => {
  it("stops a tracking without a request from a recent reading only, and at the latest a week past the 10 days", () => {
    const silent = { shippedAt: "2026-11-25T10:00:00.000Z", lastScanAt: "2026-11-28T10:00:00.000Z", movedAt: null };
    // 12 days without news, read 5 days ago at most (the longest gap between two passes).
    expect(stopWithoutAsking({ ...silent, checkedAt: "2026-12-05T08:30:00.000Z" }, now)).toBe(true);
    // Read longer ago (a pause, an outage): read once more first.
    expect(stopWithoutAsking({ ...silent, checkedAt: "2026-12-05T08:29:00.000Z" }, now)).toBe(false);
    expect(stopWithoutAsking({ ...silent, checkedAt: "" }, now)).toBe(false);
    // Easter 2027: Thursday 15:30 to Tuesday 08:30 in Zurich (Good Friday and Easter Monday are Vaud holidays).
    expect(stopWithoutAsking({ shippedAt: "2027-03-15T10:00:00.000Z", lastScanAt: "2027-03-19T10:00:00.000Z", movedAt: null, checkedAt: "2027-03-25T14:30:00.000Z" }, new Date("2027-03-30T06:30:00Z"))).toBe(true);
    // A week past the 10 days (17 days without news), even an old reading stops it: never asked forever.
    expect(stopWithoutAsking({ shippedAt: "2026-11-20T10:00:00.000Z", lastScanAt: "2026-11-23T08:30:00.000Z", movedAt: null, checkedAt: "2026-11-25T08:30:00.000Z" }, now)).toBe(true);
    // Less than 10 days without news: never.
    expect(stopWithoutAsking({ ...silent, lastScanAt: "2026-12-01T10:00:00.000Z", checkedAt: "2026-12-09T08:30:00.000Z" }, now)).toBe(false);
  });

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

  it("calls 10 days without news stuck whatever the threshold, and keeps when a parcel was first found at a post office", () => {
    const silent = factsOf(parcel("k", "2026-11-20T10:00:00Z"), { ok: true, key: "k", mailpieceKey: "abc-123", status: "ON_GOING_DELIVERY", statusText: null, lastScanAt: new Date("2026-11-29T20:00:00Z"), lastScanText: null }, now, 15);
    expect(silent.businessDays).toBe(9);
    expect(judge(silent, undefined, 15).outcome).toBe("STUCK");
    const again = { ...silent, carrierStatus: "WAITING_FOR_PICKUP" };
    expect(judge(again, taskRef("k", "OPEN", { carrierStatus: "WAITING_FOR_PICKUP", movedAt: "2026-12-02T07:30:00.000Z" }), 3)).toEqual({ outcome: "FOUND", movedAt: "2026-12-02T07:30:00.000Z" });
    expect(judge(again, taskRef("k", "OPEN"), 3)).toEqual({ outcome: "FOUND", movedAt: now.toISOString() });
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
