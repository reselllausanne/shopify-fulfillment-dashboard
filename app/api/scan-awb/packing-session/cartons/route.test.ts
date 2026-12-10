import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakePackingDb } from "@/lib/packing/__tests__/fakeDb";
import { boxItemOf, type CartonItem, type PackingSessionEntry } from "@/lib/packing/types";

const fake = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, key) => (fake.current as Record<string, unknown>)[key as string] }),
}));

import { DELETE, GET, POST } from "./route";
import { POST as CLOSE } from "./close/route";

const URL_BASE = "http://localhost/api/scan-awb/packing-session/cartons";
const call = (handler: (req: NextRequest) => Promise<Response>, body: unknown, path = "") =>
  handler(new NextRequest(`${URL_BASE}${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));

const A = { id: "station-a", label: "Poste A" };
const B = { id: "station-b", label: "Poste B" };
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
const add = (station: unknown, e: PackingSessionEntry = entry()) => call(POST, { station, item: boxItemOf(e) });
const parcel = (extra: Partial<CartonItem> = {}): CartonItem => ({
  kind: "ORDER",
  channel: "DECATHLON",
  boxKey: "DECATHLON:d-1",
  boxLabel: "D-1",
  orderKey: "d-1",
  lineRef: "DECATHLON:L1",
  unitIndex: 0,
  unitId: null,
  labelCode: null,
  payload: { key: "DECATHLON:L1:0", parcel: "DECATHLON:d-1", serverId: "forged" },
  ...extra,
});
const addParcel = (station: unknown, extra: Partial<CartonItem> = {}) => call(POST, { station, item: parcel(extra) });
const list = (kind?: string) => GET(new NextRequest(`${URL_BASE}${kind ? `?kind=${kind}` : ""}`));

let db: ReturnType<typeof makeFakePackingDb>;
beforeEach(() => {
  db = makeFakePackingDb();
  fake.current = db.db;
});

describe("shared open cartons — API", () => {
  it("a pair added by one station is listed for every station", async () => {
    const res = await add(A);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, entry: { lineRef: "line-1", station: "station-a", stationLabel: "Poste A" } });
    const listed = await (await list()).json();
    expect(listed).toMatchObject({ ok: true, available: true });
    expect(listed.entries.map((e: { lineRef: string; station: string }) => [e.lineRef, e.station])).toEqual([["line-1", "station-a"]]);
  });

  it("two stations adding the same unit: the second gets 409 naming the other carton and station", async () => {
    expect((await add(A)).status).toBe(200);
    const res = await add(B);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: "Cette unité est déjà dans le carton « Wohlen » du poste « Poste A ».",
      conflict: { kind: "LINE_UNIT", cartonLabel: "Wohlen", station: "station-a", stationLabel: "Poste A", sameCarton: false },
    });
  });

  it("the same label in two cartons is a 409 too, whatever the order line", async () => {
    await add(A, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    const res = await add(B, entry({ lineId: "l2", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    expect(res.status).toBe(409);
    expect((await res.json()).conflict).toMatchObject({ kind: "UNIT", stationLabel: "Poste A" });
  });

  it("closing a carton frees its pairs: the other station can take them", async () => {
    await add(A, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    expect((await add(B, entry({ lineId: "l1" }))).status).toBe(409);
    const closed = await call(CLOSE, { station: A, boxKey: "wohlen" }, "/close");
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ ok: true, released: 1, closed: true });
    expect((await (await list()).json()).entries).toHaveLength(0);
    expect((await add(B, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }))).status).toBe(200);
  });

  it("taking a pair out frees it", async () => {
    await add(A);
    const out = await call(DELETE, { station: B, refs: [{ lineRef: "line-1", unitIndex: 0 }] });
    expect(await out.json()).toMatchObject({ ok: true, released: 1 });
    expect((await add(B)).status).toBe(200);
  });

  it("answers 503 'unavailable' on every route when the tables are not installed (the screens keep their browser copy)", async () => {
    db.state.missing = true;
    const answers = [await list(), await add(A), await call(DELETE, { station: A, refs: [{ lineRef: "l1" }] }), await call(CLOSE, { station: A, boxKey: "wohlen" }, "/close")];
    expect(answers.map((r) => r.status)).toEqual([503, 503, 503, 503]);
    expect(await answers[0].json()).toMatchObject({ ok: false, available: false });
  });

  it("answers 500 (not 'unavailable') for another database failure, so a screen retries instead of dropping to local mode for good", async () => {
    db.state.failNext = new Error("connection reset");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await list();
    expect(res.status).toBe(500);
    expect((await res.json()).available).toBeUndefined();
  });

  it("refuses what it can not read before touching the database", async () => {
    expect((await add(null)).status).toBe(400);
    expect((await call(POST, { station: A, item: { ...boxItemOf(entry()), lineRef: "" } })).status).toBe(400);
    expect((await call(POST, { station: A, item: { ...boxItemOf(entry()), unitIndex: -1 } })).status).toBe(400);
    expect((await call(POST, { station: A, item: { ...boxItemOf(entry()), kind: "SOMETHING" } })).status).toBe(400);
    expect((await call(POST, { station: A, item: { ...boxItemOf(entry()), payload: "text" } })).status).toBe(400);
    expect((await call(POST, { station: A, item: { ...boxItemOf(entry()), payload: { huge: "x".repeat(30_000) } } })).status).toBe(400);
    expect((await call(POST, { station: A, item: parcel({ channel: "" }) })).status).toBe(400);
    expect((await call(POST, "not json")).status).toBe(400);
    expect((await call(DELETE, { station: A, refs: [] })).status).toBe(400);
    expect((await call(CLOSE, { station: A }, "/close")).status).toBe(400);
    expect(db.state.calls).toBe(0);
  });

  it("never stores what only the server sets (row id, station of another carton) inside an entry", async () => {
    await add(A, entry({ serverId: "forged", station: "someone", stationLabel: "Someone" }));
    expect(db.entries[0].payload).not.toHaveProperty("serverId");
    expect(db.entries[0].payload).not.toHaveProperty("station");
  });
});

describe("shared open parcels of customer orders — API", () => {
  it("a parcel pair is listed with its kind, and the list can be asked for one kind", async () => {
    await add(A);
    const res = await addParcel(B);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, entry: { kind: "ORDER", channel: "DECATHLON", station: "station-b", cartonLabel: "D-1" } });
    expect((await (await list("ORDER")).json()).entries.map((e: { kind: string }) => e.kind)).toEqual(["ORDER"]);
    expect((await (await list("BOX")).json()).entries.map((e: { kind: string }) => e.kind)).toEqual(["BOX"]);
    expect((await (await list()).json()).entries).toHaveLength(2);
    // Whatever only the server sets is not stored in the payload.
    expect(db.entries.find((e) => e.channel === "DECATHLON")?.payload).not.toHaveProperty("serverId");
  });

  it("another station's pair of an order whose parcel is open elsewhere is a 409 naming that station", async () => {
    await addParcel(A);
    const res = await addParcel(B, { lineRef: "DECATHLON:L2", payload: { key: "DECATHLON:L2:0" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: "Cette commande est déjà en cours d'emballage au poste « Poste A ».", conflict: { kind: "ORDER", station: "station-a", stationLabel: "Poste A" } });
  });

  it("closing the parcel by its pairs frees the order for the other station", async () => {
    await addParcel(A);
    const closed = await call(CLOSE, { station: A, kind: "ORDER", channel: "DECATHLON", boxKey: "DECATHLON:d-1", refs: [{ channel: "DECATHLON", lineRef: "DECATHLON:L1", unitIndex: 0 }] }, "/close");
    expect(await closed.json()).toMatchObject({ ok: true, released: 1, closed: true });
    expect((await addParcel(B)).status).toBe(200);
  });
});
