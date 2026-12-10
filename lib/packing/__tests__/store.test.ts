import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakePackingDb } from "./fakeDb";
import { PACKING_SESSION_STORAGE_KEY, type PackingSessionEntry } from "../types";
import { orderLane, ORDER_STORAGE_KEY, type OrderEntry } from "@/app/warehouse/emballage/pack";
import { boxLane } from "../lanes";
import { createPackingStore } from "../store";

const fake = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, key) => (fake.current as Record<string, unknown>)[key as string] }),
}));

import { DELETE, GET, POST } from "@/app/api/scan-awb/packing-session/cartons/route";
import { POST as CLOSE } from "@/app/api/scan-awb/packing-session/cartons/close/route";

/** The browsers talk to the real routes, which talk to the fake database: what two stations would share. */
let down = false;
const server = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (down) throw new Error("fetch failed");
  const url = String(input);
  const req = new NextRequest(`http://localhost${url}`, { method: init?.method ?? "GET", body: init?.body as string | undefined });
  const method = init?.method ?? "GET";
  if (url.endsWith("/close")) return CLOSE(req);
  if (method === "DELETE") return DELETE(req);
  if (method === "POST") return POST(req);
  return GET(req);
}) as typeof fetch;

const storageOf = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

const station = (id: string, label: string) => {
  const storage = storageOf();
  const warn = vi.fn();
  const store = createPackingStore({ fetch: server, storage, station: () => ({ id, label }), warn }, boxLane);
  return { store, storage, warn };
};

const entry = (extra: Partial<PackingSessionEntry> = {}): PackingSessionEntry => ({
  scannedAt: "2026-12-10T09:00:00.000Z",
  scanCode: "0195866123456",
  galaxusOrderId: "G-1",
  galaxusOrderDbId: "order-1",
  galaxusOrderNumber: "1",
  orderDate: "2026-12-01T00:00:00.000Z",
  lineId: "line-1",
  lineNumber: 1,
  unitIndex: 0,
  supplierPid: "STX_0195866123456",
  gtin: "0195866123456",
  productName: "Modèle",
  sizeEU: "42",
  physicalDeliveryNoteRequired: false,
  boxKey: "wohlen",
  boxLabel: "Wohlen",
  resolvedVia: "gtin",
  ...extra,
});

let db: ReturnType<typeof makeFakePackingDb>;
beforeEach(() => {
  db = makeFakePackingDb();
  fake.current = db.db;
  down = false;
});

describe("two packing stations on one server", () => {
  it("a pair put in a carton at one station is seen by the other at its next read", async () => {
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    expect((await a.store.add(entry())).ok).toBe(true);
    const seen = await b.store.refresh();
    expect(seen.mine).toEqual([]);
    expect(seen.others.map((e) => [e.lineId, e.station, e.stationLabel, e.boxLabel])).toEqual([["line-1", "st-a", "Poste A", "Wohlen"]]);
    expect(seen.all).toHaveLength(1);
    expect(seen.shared).toBe(true);
  });

  it("the same unit added at the second station is refused (409), naming the carton and the station of the first", async () => {
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    await a.store.add(entry({ warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    const outcome = await b.store.add(entry({ warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    expect(outcome).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { stationLabel: "Poste A", cartonLabel: "Wohlen" }, message: "Cette paire est déjà dans le carton « Wohlen » du poste « Poste A »." });
    // The refusal also taught B what A holds, so its next scan is judged on the real session.
    expect(b.store.getSnapshot().others).toHaveLength(1);
    expect(b.store.getSnapshot().mine).toEqual([]);
    // B has nothing in its own browser copy.
    expect(JSON.parse(b.storage.getItem(PACKING_SESSION_STORAGE_KEY) ?? "[]")).toEqual([]);
  });

  it("a stale session still can not hold one unit twice: the server refuses what the local check could not see", async () => {
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    await b.store.refresh(); // B reads the (empty) session, then A packs, then B scans the same unit without reading again
    await a.store.add(entry());
    const outcome = await b.store.add(entry());
    expect(outcome).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "LINE_UNIT", stationLabel: "Poste A" } });
  });

  it("a carton closed at one station frees its pairs for the other", async () => {
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    await a.store.add(entry());
    await a.store.add(entry({ lineId: "line-2", unitIndex: 0 }));
    const sent = a.store.getSnapshot().mine;
    await a.store.close(sent, "wohlen");
    expect(a.store.getSnapshot().mine).toEqual([]);
    expect(JSON.parse(a.storage.getItem(PACKING_SESSION_STORAGE_KEY) ?? "[]")).toEqual([]);
    expect((await b.store.refresh()).others).toEqual([]);
    expect((await b.store.add(entry())).ok).toBe(true);
  });

  it("the server is the truth: a pair another station took out leaves this station's copy", async () => {
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    await a.store.add(entry());
    const theirs = (await b.store.refresh()).others;
    expect(await b.store.remove(theirs)).toEqual({ ok: true });
    const after = await a.store.refresh();
    expect(after.mine).toEqual([]);
    expect(JSON.parse(a.storage.getItem(PACKING_SESSION_STORAGE_KEY) ?? "[]")).toEqual([]);
  });

  it("a pair is refused at once, without the server, when this station already holds it", async () => {
    const a = station("st-a", "Poste A");
    await a.store.add(entry());
    const calls = db.state.calls;
    expect(await a.store.add(entry())).toMatchObject({ ok: false, reason: "DUPLICATE", message: "Cette paire est déjà dans un carton." });
    expect(db.state.calls).toBe(calls);
  });
});

describe("without the shared tables, or without the server: the browser's copy, as before", () => {
  it("falls back to the browser when the tables are not installed, with a console warning, and breaks nothing", async () => {
    db.state.missing = true;
    const a = station("st-a", "Poste A");
    const outcome = await a.store.add(entry());
    expect(outcome).toMatchObject({ ok: true, shared: false });
    expect(a.store.getSnapshot()).toMatchObject({ shared: false, mine: [{ lineId: "line-1" }] });
    expect(a.warn).toHaveBeenCalledTimes(1);
    expect(a.warn.mock.calls[0][0]).toContain("migration packing_cartons non appliquée");
    // The copy is the old one: same key, same shape, no server id.
    expect(JSON.parse(a.storage.getItem(PACKING_SESSION_STORAGE_KEY) ?? "[]")).toEqual([entry()]);
    // Further pairs, polls and removals keep working locally and the warning is not repeated.
    await a.store.add(entry({ lineId: "line-2" }));
    await a.store.refresh();
    expect(a.store.getSnapshot().mine).toHaveLength(2);
    expect(await a.store.remove([entry()])).toEqual({ ok: true });
    expect(a.store.getSnapshot().mine.map((e) => e.lineId)).toEqual(["line-2"]);
    expect(a.warn).toHaveBeenCalledTimes(1);
    // Two tabs of one browser still share it through the storage.
    const otherTab = createPackingStore({ fetch: server, storage: a.storage, station: () => ({ id: "st-a", label: "Poste A" }), warn: vi.fn() }, boxLane);
    expect((await otherTab.refresh()).mine.map((e) => e.lineId)).toEqual(["line-2"]);
  });

  it("sends what was kept in the browser once the tables are installed", async () => {
    db.state.missing = true;
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    await a.store.add(entry());
    db.state.missing = false;
    const after = await a.store.refresh();
    expect(after).toMatchObject({ shared: true, mine: [{ lineId: "line-1", serverId: expect.any(String) }] });
    expect((await b.store.refresh()).others.map((e) => e.lineId)).toEqual(["line-1"]);
  });

  it("an existing carton in the browser (from before the shared session) is adopted by the server at the first read", async () => {
    const a = station("st-a", "Poste A");
    a.storage.setItem(PACKING_SESSION_STORAGE_KEY, JSON.stringify([entry(), entry({ lineId: "line-2" })]));
    const after = await a.store.refresh();
    expect(after.mine.map((e) => [e.lineId, Boolean(e.serverId)])).toEqual([["line-1", true], ["line-2", true]]);
    expect(db.entries).toHaveLength(2);
  });

  it("a pair added offline that another station took meanwhile is not kept, and the operator is told which carton", async () => {
    down = true;
    const a = station("st-a", "Poste A");
    const b = station("st-b", "Poste B");
    expect(await a.store.add(entry())).toMatchObject({ ok: true, shared: false });
    expect(a.warn.mock.calls[0][0]).toContain("injoignable");
    down = false;
    expect((await b.store.add(entry())).ok).toBe(true);
    const after = await a.store.refresh();
    expect(after.mine).toEqual([]);
    expect(after.others.map((e) => e.stationLabel)).toEqual(["Poste B"]);
    expect(after.notice).toBe("1 paire retirée de ce poste : Cette unité est déjà dans le carton « Wohlen » du poste « Poste B ».");
    a.store.dismissNotice();
    expect(a.store.getSnapshot().notice).toBeNull();
  });

  it("a removal made while the server was unreachable is sent when it answers again, not undone by the server's list", async () => {
    const a = station("st-a", "Poste A");
    await a.store.add(entry());
    const [mine] = a.store.getSnapshot().mine;
    down = true;
    await a.store.remove([mine]);
    expect(a.store.getSnapshot().mine).toEqual([]);
    expect(db.entries.filter((e) => e.closedAt === null)).toHaveLength(1);
    down = false;
    const after = await a.store.refresh();
    expect(after.mine).toEqual([]);
    expect(db.entries.filter((e) => e.closedAt === null)).toHaveLength(0);
    expect(db.entries[0].closeReason).toBe("REMOVED");
  });

  it("a carton closed while the server was unreachable is closed on it afterwards", async () => {
    const a = station("st-a", "Poste A");
    await a.store.add(entry());
    const sent = a.store.getSnapshot().mine;
    down = true;
    await a.store.close(sent, "wohlen");
    down = false;
    await a.store.refresh();
    expect(db.entries[0].closeReason).toBe("SHIPPED");
    expect(db.cartons[0].closedAt).not.toBeNull();
  });
});

describe("a server that does not answer", () => {
  it("counts as out of reach after the timeout, and the scan goes on in the browser", async () => {
    const hang = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const warn = vi.fn();
    const store = createPackingStore({ fetch: hang, storage: storageOf(), station: () => ({ id: "st-a", label: "Poste A" }), warn, timeoutMs: 20 }, boxLane);
    expect(await store.add(entry())).toMatchObject({ ok: true, shared: false });
    expect(store.getSnapshot()).toMatchObject({ shared: false, mine: [{ lineId: "line-1" }] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────── customer-order parcels: the same session, the ORDER lane ─────────────────────────

const parcelStation = (id: string, label: string) => {
  const storage = storageOf();
  const warn = vi.fn();
  const store = createPackingStore({ fetch: server, storage, station: () => ({ id, label }), warn }, orderLane);
  return { store, storage, warn };
};

/** One pair of a customer order's parcel, as the Emballage desk stores it. */
const pair = (line: string, extra: Partial<OrderEntry> = {}, order = "order-9"): OrderEntry =>
  ({
    key: `SHOPIFY:${line}:0`,
    parcel: `SHOPIFY:${order}`,
    parcelLabel: "#1009",
    at: "2026-12-10T09:00:00.000Z",
    row: { channel: "SHOPIFY", channelLabel: "Shopify", orderRef: "#1009", orderKey: order, lineRef: line, key: `SHOPIFY:${line}:0`, unitNo: 1 },
    unitId: null,
    box: null,
    ...extra,
  }) as unknown as OrderEntry;

describe("two packing stations and the parcels of customer orders", () => {
  it("an order's parcel is shown to the other station and takes no pair there, not even another unit of the order", async () => {
    const a = parcelStation("st-a", "Poste A");
    const b = parcelStation("st-b", "Poste B");
    expect((await a.store.add(pair("L1"))).ok).toBe(true);
    const seen = await b.store.refresh();
    expect(seen.mine).toEqual([]);
    expect(seen.others.map((e) => [e.key, e.station, e.stationLabel])).toEqual([["SHOPIFY:L1:0", "st-a", "Poste A"]]);
    // The other unit of the same order, scanned at B: refused before it leaves the browser (the session says so)…
    expect(await b.store.add(pair("L2"))).toMatchObject({ ok: false, reason: "DUPLICATE", message: "Cette commande est déjà en cours d'emballage au poste « Poste A »." });
    // …and by the server when B had not read A's parcel yet.
    const late = parcelStation("st-b", "Poste B");
    expect(await late.store.add(pair("L2"))).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "ORDER", stationLabel: "Poste A" } });
    // A's own station keeps adding to its parcel.
    expect((await a.store.add(pair("L2"))).ok).toBe(true);
    expect(db.entries.filter((e) => e.closedAt === null)).toHaveLength(2);
  });

  it("two stations scanning the same unit at the same moment: exactly one wins", async () => {
    const a = parcelStation("st-a", "Poste A");
    const b = parcelStation("st-b", "Poste B");
    const [x, y] = await Promise.all([a.store.add(pair("L1")), b.store.add(pair("L1"))]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect(db.entries.filter((e) => e.closedAt === null)).toHaveLength(1);
  });

  it("closing the parcel frees the order: the other station can open it, with the pair that left gone from every list", async () => {
    const a = parcelStation("st-a", "Poste A");
    const b = parcelStation("st-b", "Poste B");
    await a.store.add(pair("L1"));
    const sent = a.store.getSnapshot().mine;
    await a.store.close(sent);
    expect(a.store.getSnapshot().mine).toEqual([]);
    expect((await b.store.refresh()).others).toEqual([]);
    expect(db.cartons[0]).toMatchObject({ kind: "ORDER", closedAt: expect.anything() });
    expect((await b.store.add(pair("L1"))).ok).toBe(true);
  });

  it("a station takes a pair out of another station's parcel (a desk left open) and the order is free again", async () => {
    const a = parcelStation("st-a", "Poste A");
    const b = parcelStation("st-b", "Poste B");
    await a.store.add(pair("L1"));
    const [theirs] = (await b.store.refresh()).others;
    expect(await b.store.remove([theirs])).toEqual({ ok: true });
    expect(db.entries[0].closeReason).toBe("REMOVED");
    expect((await b.store.add(pair("L1"))).ok).toBe(true);
  });

  it("the parcels and the cartons are two lanes of the same server: a shelf pair is in one of them only", async () => {
    const box = station("st-a", "Poste A");
    const parcels = parcelStation("st-b", "Poste B");
    await box.store.add(entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    expect(await parcels.store.add(pair("L5", { unitId: "u-1" }))).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "UNIT", cartonLabel: "Wohlen" } });
    // Each lane lists its own kind only.
    expect((await parcels.store.refresh()).others).toEqual([]);
    expect((await box.store.refresh()).mine.map((e) => e.lineId)).toEqual(["l1"]);
  });

  it("without the tables the parcels stay in this browser under the desk's old key, and are sent once they exist", async () => {
    db.state.missing = true;
    const a = parcelStation("st-a", "Poste A");
    expect(await a.store.add(pair("L1"))).toMatchObject({ ok: true, shared: false });
    expect(a.warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(a.storage.getItem(ORDER_STORAGE_KEY) ?? "[]").map((e: OrderEntry) => e.key)).toEqual(["SHOPIFY:L1:0"]);
    db.state.missing = false;
    expect(await a.store.refresh()).toMatchObject({ shared: true, mine: [{ key: "SHOPIFY:L1:0", serverId: expect.any(String) }] });
    expect(db.cartons[0]).toMatchObject({ kind: "ORDER", boxKey: "SHOPIFY:order-9" });
  });

  it("parcels kept by the desk before the shared session are adopted by the server at the first read", async () => {
    const a = parcelStation("st-a", "Poste A");
    a.storage.setItem(ORDER_STORAGE_KEY, JSON.stringify([pair("L1"), pair("L2")]));
    expect((await a.store.refresh()).mine.map((e) => [e.key, Boolean(e.serverId)])).toEqual([["SHOPIFY:L1:0", true], ["SHOPIFY:L2:0", true]]);
  });
});
