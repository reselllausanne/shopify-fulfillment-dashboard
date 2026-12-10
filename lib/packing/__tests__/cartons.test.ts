import { describe, expect, it } from "vitest";
import { addEntry, closeCarton, isMissingTableError, listOpenEntries, releaseEntries } from "../cartons";
import { entryColumns, type PackingSessionEntry } from "../types";
import { makeFakePackingDb } from "./fakeDb";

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

const add = (f: ReturnType<typeof makeFakePackingDb>, station = A, e: PackingSessionEntry = entry()) =>
  addEntry(f.db, { station, boxKey: e.boxKey ?? "wohlen", boxLabel: e.boxLabel ?? "Wohlen", entry: e });

describe("open cartons on the server — one pair, one open carton, across stations", () => {
  it("lists every open carton for every station, oldest pair first", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1" }));
    await add(f, B, entry({ lineId: "l2", boxKey: "buelach", boxLabel: "Bülach" }));
    const open = await listOpenEntries(f.db);
    expect(open.available && open.entries.map((e) => [e.lineRef, e.station, e.stationLabel, e.cartonLabel])).toEqual([
      ["l1", "station-a", "Poste A", "Wohlen"],
      ["l2", "station-b", "Poste B", "Bülach"],
    ]);
    // The entry comes back as the screens stored it.
    expect(open.available && open.entries[0].entry).toMatchObject({ lineId: "l1", galaxusOrderId: "G-1", boxKey: "wohlen" });
  });

  it("two stations adding the same unit: the second is refused and told which carton and station hold it", async () => {
    const f = makeFakePackingDb();
    expect((await add(f, A)).ok).toBe(true);
    const second = await add(f, B);
    expect(second).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "LINE_UNIT", cartonLabel: "Wohlen", station: "station-a", stationLabel: "Poste A", sameCarton: false } });
    expect(second.ok === false && second.reason === "CONFLICT" && second.conflict.message).toBe("Cette unité est déjà dans le carton « Wohlen » du poste « Poste A ».");
    // Nothing was added for B.
    expect(f.entries.filter((e) => e.addedByStation === "station-b")).toHaveLength(0);
  });

  it("the same shelf pair or label can not be in two open cartons, even for another order line", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    const sameUnit = await add(f, B, entry({ lineId: "l2", warehouseUnitId: "u-1", labelCode: undefined }));
    expect(sameUnit).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "UNIT", stationLabel: "Poste A" } });
    const sameLabel = await add(f, B, entry({ lineId: "l3", warehouseUnitId: undefined, labelCode: "u-1-CH01" }));
    expect(sameLabel).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "LABEL", stationLabel: "Poste A" } });
    // Another pair of the same model is not in the way.
    expect((await add(f, B, entry({ lineId: "l4", warehouseUnitId: "u-2", labelCode: "u-2-CH01" }))).ok).toBe(true);
  });

  it("the same station scanning a pair twice gets a refusal that says it is already in this very carton", async () => {
    const f = makeFakePackingDb();
    await add(f, A);
    expect(await add(f, A)).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { sameCarton: true, message: "Cette paire est déjà dans ce carton." } });
  });

  it("a station has one open carton per site, reused by its next pairs; another site opens another", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1" }));
    await add(f, A, entry({ lineId: "l2" }));
    await add(f, A, entry({ lineId: "l3", boxKey: "buelach", boxLabel: "Bülach" }));
    await add(f, B, entry({ lineId: "l4" }));
    expect(f.cartons.map((c) => [c.boxKey, c.createdByStation])).toEqual([
      ["wohlen", "station-a"],
      ["buelach", "station-a"],
      ["wohlen", "station-b"],
    ]);
  });

  it("closing a carton frees its pairs for any station, and the next pair of the station opens a new carton", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    await add(f, A, entry({ lineId: "l2" }));
    expect((await add(f, B, entry({ lineId: "l1" }))).ok).toBe(false);

    const closed = await closeCarton(f.db, { station: A, boxKey: "wohlen" });
    expect(closed).toEqual({ available: true, released: 2, closed: true });
    expect(f.entries.map((e) => e.closeReason)).toEqual(["SHIPPED", "SHIPPED"]);
    expect(f.cartons[0].closedAt).not.toBeNull();
    const open = await listOpenEntries(f.db);
    expect(open.available && open.entries).toHaveLength(0);

    // The unit and the shelf pair are free: another station (or the same one) may take them again.
    expect((await add(f, B, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }))).ok).toBe(true);
    expect((await add(f, A, entry({ lineId: "l2" }))).ok).toBe(true);
    expect(f.cartons.filter((c) => c.closedAt === null && c.createdByStation === "station-a")).toHaveLength(1);
  });

  it("closing only the pairs that left keeps the others open (partial failure of the shipment)", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1" }));
    await add(f, A, entry({ lineId: "l2" }));
    const out = await closeCarton(f.db, { station: A, boxKey: "wohlen", refs: [{ lineRef: "l1", unitIndex: 0 }] });
    expect(out).toEqual({ available: true, released: 1, closed: false });
    const open = await listOpenEntries(f.db);
    expect(open.available && open.entries.map((e) => e.lineRef)).toEqual(["l2"]);
    expect(f.cartons[0].closedAt).toBeNull();
  });

  it("taking a pair out by hand frees it (REMOVED), by row id or by order line, from any station", async () => {
    const f = makeFakePackingDb();
    const first = await add(f, A, entry({ lineId: "l1" }));
    await add(f, A, entry({ lineId: "l2", unitIndex: 1 }));
    const byId = await releaseEntries(f.db, { station: B, refs: [{ id: first.ok ? first.entry.id : "" }], reason: "REMOVED" });
    expect(byId).toEqual({ available: true, released: 1 });
    const byLine = await releaseEntries(f.db, { station: A, refs: [{ lineRef: "l2", unitIndex: 1 }], reason: "REMOVED" });
    expect(byLine).toEqual({ available: true, released: 1 });
    expect(f.entries.map((e) => e.closeReason)).toEqual(["REMOVED", "REMOVED"]);
    // Taking out a pair that is not there is not an error.
    expect(await releaseEntries(f.db, { station: A, refs: [{ lineRef: "nope", unitIndex: 0 }], reason: "REMOVED" })).toEqual({ available: true, released: 0 });
    expect((await add(f, B, entry({ lineId: "l1" }))).ok).toBe(true);
  });

  it("falls back: with the tables absent every call answers 'unavailable' instead of failing", async () => {
    const f = makeFakePackingDb();
    f.state.missing = true;
    expect(await listOpenEntries(f.db)).toEqual({ available: false });
    expect(await add(f)).toEqual({ ok: false, reason: "UNAVAILABLE" });
    expect(await releaseEntries(f.db, { station: A, refs: [{ lineRef: "l1" }], reason: "REMOVED" })).toEqual({ available: false });
    expect(await closeCarton(f.db, { station: A, boxKey: "wohlen" })).toEqual({ available: false });
  });

  it("any other database error is an error, not a silent fallback", async () => {
    const f = makeFakePackingDb();
    f.state.failNext = new Error("connection reset");
    await expect(listOpenEntries(f.db)).rejects.toThrow("connection reset");
  });

  it("an entry without its order line is refused before the database is touched", async () => {
    const f = makeFakePackingDb();
    await expect(add(f, A, entry({ lineId: "" }))).rejects.toThrow("Ligne de commande manquante.");
    expect(f.state.calls).toBe(0);
  });
});

describe("recognising a missing table", () => {
  it("knows Prisma's codes and Postgres' words, and nothing else", () => {
    expect(isMissingTableError({ code: "P2021" })).toBe(true);
    expect(isMissingTableError({ code: "P2010", meta: { code: "42P01" } })).toBe(true);
    expect(isMissingTableError(new Error('relation "public.PackingCartonEntry" does not exist'))).toBe(true);
    expect(isMissingTableError(new Error('relation "OrderBookUnit" does not exist'))).toBe(false);
    expect(isMissingTableError(new Error("connection reset"))).toBe(false);
    expect(isMissingTableError(null)).toBe(false);
  });
});

describe("what the server keeps next to an entry", () => {
  it("reads the unique columns from the entry itself", () => {
    expect(entryColumns(entry({ unitIndex: 2, warehouseUnitId: " u-1 ", labelCode: "u-1-CH01" }))).toEqual({
      channel: "GALAXUS_WAREHOUSE",
      orderKey: "order-1",
      lineRef: "line-1",
      unitIndex: 2,
      unitId: "u-1",
      labelCode: "u-1-CH01",
    });
    expect(entryColumns(entry({ warehouseUnitId: null, labelCode: undefined }))).toMatchObject({ unitId: null, labelCode: null });
  });
});
