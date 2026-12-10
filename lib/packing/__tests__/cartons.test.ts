import { describe, expect, it } from "vitest";
import { addEntry, closeCarton, isMissingTableError, listOpenEntries, releaseEntries } from "../cartons";
import { boxItemOf, type CartonItem, type PackingSessionEntry } from "../types";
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

const add = (f: ReturnType<typeof makeFakePackingDb>, station = A, e: PackingSessionEntry = entry()) => addEntry(f.db, { station, item: boxItemOf(e) });

/** One pair of a customer order's parcel (Shopify, Galaxus direct, Decathlon). */
const parcelItem = (extra: Partial<CartonItem> = {}): CartonItem => ({
  kind: "ORDER",
  channel: "SHOPIFY",
  boxKey: "SHOPIFY:order-9",
  boxLabel: "#1009",
  orderKey: "order-9",
  lineRef: "SHOPIFY:L1",
  unitIndex: 0,
  unitId: null,
  labelCode: null,
  payload: { key: "SHOPIFY:L1:0", parcel: "SHOPIFY:order-9" },
  ...extra,
});
const addParcel = (f: ReturnType<typeof makeFakePackingDb>, station = A, extra: Partial<CartonItem> = {}) => addEntry(f.db, { station, item: parcelItem(extra) });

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
    expect(open.available && open.entries[0].payload).toMatchObject({ lineId: "l1", galaxusOrderId: "G-1", boxKey: "wohlen" });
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

describe("customer-order parcels (kind ORDER) in the same tables", () => {
  it("an order's parcel is open on ONE station: another station's pair of the same order is refused and names the station", async () => {
    const f = makeFakePackingDb();
    expect((await addParcel(f, A)).ok).toBe(true);
    // Same order, ANOTHER unit of it, from another station: not the same unit, but the parcel is A's.
    const second = await addParcel(f, B, { lineRef: "SHOPIFY:L2", payload: { key: "SHOPIFY:L2:0" } });
    expect(second).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "ORDER", cartonLabel: "#1009", station: "station-a", stationLabel: "Poste A", sameCarton: false } });
    expect(second.ok === false && second.reason === "CONFLICT" && second.conflict.message).toBe("Cette commande est déjà en cours d'emballage au poste « Poste A ».");
    // The refused pair opened nothing: no empty parcel is left holding the order.
    expect(f.cartons.filter((c) => c.closedAt === null)).toHaveLength(1);
    // The owner adds its other pairs to the same parcel.
    expect((await addParcel(f, A, { lineRef: "SHOPIFY:L2", payload: { key: "SHOPIFY:L2:0" } })).ok).toBe(true);
    expect(f.cartons.filter((c) => c.closedAt === null && c.kind === "ORDER")).toHaveLength(1);
  });

  it("a BOX and an ORDER parcel are different cartons, and different orders open different parcels", async () => {
    const f = makeFakePackingDb();
    await add(f, A);
    await addParcel(f, A);
    await addParcel(f, B, { boxKey: "SHOPIFY:order-10", boxLabel: "#1010", orderKey: "order-10", lineRef: "SHOPIFY:L7" });
    expect(f.cartons.map((c) => [c.kind, c.boxKey, c.createdByStation])).toEqual([
      ["BOX", "wohlen", "station-a"],
      ["ORDER", "SHOPIFY:order-9", "station-a"],
      ["ORDER", "SHOPIFY:order-10", "station-b"],
    ]);
  });

  it("the same unit, shelf pair or label is held by one open carton across kinds (a box pair can not also be in a parcel)", async () => {
    const f = makeFakePackingDb();
    await add(f, A, entry({ lineId: "l1", warehouseUnitId: "u-1", labelCode: "u-1-CH01" }));
    expect(await addParcel(f, B, { lineRef: "SHOPIFY:L5", unitId: "u-1" })).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "UNIT", cartonLabel: "Wohlen", stationLabel: "Poste A" } });
    await addParcel(f, B, { boxKey: "SHOPIFY:order-12", boxLabel: "#1012", orderKey: "order-12", lineRef: "SHOPIFY:L6", unitId: "u-6" });
    expect(await add(f, A, entry({ lineId: "l9", warehouseUnitId: "u-6" }))).toMatchObject({ ok: false, conflict: { kind: "UNIT", cartonLabel: "#1012", stationLabel: "Poste B" } });
  });

  it("the list can be asked for one kind", async () => {
    const f = makeFakePackingDb();
    await add(f, A);
    await addParcel(f, B);
    const boxes = await listOpenEntries(f.db, "BOX");
    const parcels = await listOpenEntries(f.db, "ORDER");
    const all = await listOpenEntries(f.db);
    expect(boxes.available && boxes.entries.map((e) => e.kind)).toEqual(["BOX"]);
    expect(parcels.available && parcels.entries.map((e) => [e.kind, e.station, e.channel])).toEqual([["ORDER", "station-b", "SHOPIFY"]]);
    expect(all.available && all.entries).toHaveLength(2);
  });

  it("closing the parcel (its refs) frees the order for any station; taking out its last pair does too", async () => {
    const f = makeFakePackingDb();
    await addParcel(f, A);
    const sent = await closeCarton(f.db, { station: A, kind: "ORDER", channel: "SHOPIFY", boxKey: "SHOPIFY:order-9", refs: [{ channel: "SHOPIFY", lineRef: "SHOPIFY:L1", unitIndex: 0 }] });
    expect(sent).toEqual({ available: true, released: 1, closed: true });
    expect(f.cartons[0].closedAt).not.toBeNull();
    expect((await addParcel(f, B)).ok).toBe(true);
    const out = await releaseEntries(f.db, { station: B, refs: [{ channel: "SHOPIFY", lineRef: "SHOPIFY:L1", unitIndex: 0 }], reason: "REMOVED" });
    expect(out).toEqual({ available: true, released: 1 });
    expect((await addParcel(f, A)).ok).toBe(true);
  });

  it("closing by order key closes this station's parcel only", async () => {
    const f = makeFakePackingDb();
    await addParcel(f, A);
    expect(await closeCarton(f.db, { station: B, kind: "ORDER", channel: "SHOPIFY", boxKey: "SHOPIFY:order-9" })).toEqual({ available: true, released: 0, closed: false });
    expect(await closeCarton(f.db, { station: A, kind: "ORDER", channel: "SHOPIFY", boxKey: "SHOPIFY:order-9" })).toEqual({ available: true, released: 1, closed: true });
  });

  it("a refused pair that opened a carton closes it again (an empty parcel would hold the order)", async () => {
    const f = makeFakePackingDb();
    await addParcel(f, A);
    // Station A's second parcel pair is the same unit again: refused, the parcel stays A's with its one pair.
    expect(await addParcel(f, A)).toMatchObject({ ok: false, conflict: { kind: "LINE_UNIT", sameCarton: true } });
    expect(f.cartons.filter((c) => c.closedAt === null)).toHaveLength(1);
    // A pair of another order refused because its shelf pair is taken leaves no empty parcel behind.
    await addParcel(f, A, { lineRef: "SHOPIFY:L3", unitId: "u-3", payload: {} });
    const refused = await addParcel(f, B, { boxKey: "SHOPIFY:order-20", boxLabel: "#1020", orderKey: "order-20", lineRef: "SHOPIFY:L20", unitId: "u-3" });
    expect(refused).toMatchObject({ ok: false, conflict: { kind: "UNIT" } });
    expect(f.cartons.filter((c) => c.closedAt === null && c.boxKey === "SHOPIFY:order-20")).toHaveLength(0);
  });
});

describe("what the server keeps next to an entry", () => {
  it("reads the unique columns from the entry itself", () => {
    expect(boxItemOf(entry({ unitIndex: 2, warehouseUnitId: " u-1 ", labelCode: "u-1-CH01" }))).toMatchObject({
      kind: "BOX",
      channel: "GALAXUS_WAREHOUSE",
      boxKey: "wohlen",
      orderKey: "order-1",
      lineRef: "line-1",
      unitIndex: 2,
      unitId: "u-1",
      labelCode: "u-1-CH01",
    });
    expect(boxItemOf(entry({ warehouseUnitId: null, labelCode: undefined }))).toMatchObject({ unitId: null, labelCode: null });
  });
});
