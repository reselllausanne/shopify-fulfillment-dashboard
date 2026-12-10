import { describe, expect, it } from "vitest";
import { boxLane, findHolder, type CartonTransient, type Lane } from "../lanes";
import { findDuplicate, fromServer, reconcile } from "../session";
import { boxItemOf, type PackingSessionEntry, type SharedCartonEntry } from "../types";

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
  supplierPid: "STX_1",
  gtin: "0195866123456",
  productName: "Modèle",
  sizeEU: "42",
  physicalDeliveryNoteRequired: false,
  boxKey: "wohlen",
  boxLabel: "Wohlen",
  resolvedVia: "gtin",
  ...extra,
});

const shared = (e: PackingSessionEntry, station: string, id = `row-${e.lineId}-${e.unitIndex}`): SharedCartonEntry => ({
  id,
  cartonId: `carton-${station}`,
  cartonLabel: "Wohlen",
  boxKey: "wohlen",
  station,
  stationLabel: `Poste ${station}`,
  addedBy: station,
  addedAt: "2026-12-10T09:00:00.000Z",
  channel: "GALAXUS_WAREHOUSE",
  lineRef: e.lineId,
  unitIndex: e.unitIndex,
  unitId: e.warehouseUnitId ?? null,
  labelCode: e.labelCode ?? null,
  kind: "BOX",
  payload: e,
});

describe("duplicates in a session", () => {
  it("same unit of the same line, same shelf pair, same label: one pair, one carton", () => {
    const held = [entry({ warehouseUnitId: "u-1", labelCode: "u-1-CH01" })];
    expect(findDuplicate(boxLane, held, entry())).not.toBeNull();
    expect(findDuplicate(boxLane, held, entry({ lineId: "l9", warehouseUnitId: "u-1" }))).not.toBeNull();
    expect(findDuplicate(boxLane, held, entry({ lineId: "l9", labelCode: "u-1-CH01" }))).not.toBeNull();
    expect(findDuplicate(boxLane, held, entry({ lineId: "l9", warehouseUnitId: "u-2", labelCode: "u-2-CH01" }))).toBeNull();
    expect(findDuplicate(boxLane, held, entry({ unitIndex: 1 }))).toBeNull();
    expect(findDuplicate(boxLane, [entry({ warehouseUnitId: null })], entry({ lineId: "l9", warehouseUnitId: null }))).toBeNull();
  });
});

describe("this browser's copy meets the server's list", () => {
  it("lists this station's pairs and the others' apart, the others carrying who holds them", () => {
    const mineOnServer = shared(entry({ lineId: "l1" }), "a");
    const theirs = shared(entry({ lineId: "l2" }), "b");
    const r = reconcile({ lane: boxLane, local: [], server: [mineOnServer, theirs], station: "a" });
    expect(r.mine.map((e) => [e.lineId, e.serverId, e.station])).toEqual([["l1", "row-l1-0", undefined]]);
    expect(r.others.map((e) => [e.lineId, e.serverId, e.station, e.stationLabel])).toEqual([["l2", "row-l2-0", "b", "Poste b"]]);
  });

  it("drops a synced pair the server no longer lists (sent or taken out elsewhere)", () => {
    const r = reconcile({ lane: boxLane, local: [{ ...entry({ lineId: "gone" }), serverId: "row-gone" }], server: [], station: "a" });
    expect(r.mine).toEqual([]);
    expect(r.toPush).toEqual([]);
  });

  it("sends a pair only this browser knows, unless the server already has it or another station holds it", () => {
    const fresh = entry({ lineId: "fresh" });
    const already = entry({ lineId: "l1" });
    const taken = entry({ lineId: "l2" });
    const r = reconcile({ lane: boxLane, local: [fresh, already, taken], server: [shared(already, "a"), shared(taken, "b")], station: "a" });
    expect(r.toPush.map((e) => e.lineId)).toEqual(["fresh"]);
    expect(r.dropped.map((d) => [d.entry.lineId, d.heldBy.stationLabel])).toEqual([["l2", "Poste b"]]);
    expect(r.mine.map((e) => e.lineId)).toEqual(["l1", "fresh"]);
  });

  it("another station's pair holding the same shelf pair or label also drops the offline one", () => {
    const offline = entry({ lineId: "l9", warehouseUnitId: "u-1" });
    const theirs = shared(entry({ lineId: "l1", warehouseUnitId: "u-1" }), "b");
    expect(reconcile({ lane: boxLane, local: [offline], server: [theirs], station: "a" }).dropped).toHaveLength(1);
  });

  it("restores the shelf pair and the label from the server's columns, and never carries the station of another carton into one's own", () => {
    const row = shared(entry({ warehouseUnitId: undefined, labelCode: undefined }), "a");
    row.unitId = "u-7";
    row.labelCode = "u-7-CH01";
    expect(fromServer(boxLane, row, "a")).toMatchObject({ warehouseUnitId: "u-7", labelCode: "u-7-CH01", serverId: row.id });
    expect(fromServer(boxLane, row, "a")).not.toHaveProperty("station");
    expect(fromServer(boxLane, row, "z")).toMatchObject({ station: "a", stationLabel: "Poste a" });
  });
});

// A lane for customer-order parcels, as the desk defines it (only what the store needs).
type Parcel = { key: string; parcel: string; channel: string; unitId: string | null } & CartonTransient;
const parcelLane: Lane<Parcel> = {
  kind: "ORDER",
  storageKey: "test.parcels",
  pendingKey: "test.parcels.pending",
  toItem: (e) => ({ kind: "ORDER", channel: e.channel, boxKey: e.parcel, boxLabel: e.parcel, orderKey: e.parcel, lineRef: e.key.split(":")[1], unitIndex: Number(e.key.split(":")[2]), unitId: e.unitId, labelCode: null, payload: e }),
  parse: (raw) => (raw as Parcel | null) ?? null,
  fromRow: (row) => row.payload as Parcel,
};
const pair = (line: string, extra: Partial<Parcel> = {}): Parcel => ({ key: `SHOPIFY:${line}:0`, parcel: "SHOPIFY:order-9", channel: "SHOPIFY", unitId: null, ...extra });
const sharedParcel = (p: Parcel, station: string): SharedCartonEntry => ({ ...shared(entry(), station, `row-${p.key}`), cartonLabel: "#1009", boxKey: p.parcel, channel: p.channel, lineRef: p.key.split(":")[1], unitIndex: 0, unitId: p.unitId, kind: "ORDER", payload: p });

describe("customer-order parcels in a session (lane ORDER)", () => {
  it("the same unit, or the same shelf pair, in another parcel is refused", () => {
    const held = [pair("L1", { unitId: "u-1", station: "b", stationLabel: "Poste b" })];
    expect(findHolder(parcelLane, held, pair("L1"))?.kind).toBe("LINE_UNIT");
    expect(findHolder(parcelLane, held, pair("L2", { parcel: "SHOPIFY:order-10", unitId: "u-1" }))?.kind).toBe("UNIT");
    expect(findHolder(parcelLane, held, pair("L2", { parcel: "SHOPIFY:order-10" }))).toBeNull();
  });

  it("an order whose parcel another station holds takes no pair here, even another unit of it", () => {
    const theirs = pair("L1", { station: "b", stationLabel: "Poste b" });
    expect(findHolder(parcelLane, [theirs], pair("L2"))).toMatchObject({ kind: "ORDER", holder: theirs });
    // This station's own parcel of the order takes more pairs.
    expect(findHolder(parcelLane, [pair("L1")], pair("L2"))).toBeNull();
  });

  it("an offline pair of an order whose parcel another station opened meanwhile is not kept", () => {
    const offline = pair("L2");
    const r = reconcile({ lane: parcelLane, local: [offline, pair("L5", { parcel: "SHOPIFY:order-12" })], server: [sharedParcel(pair("L1"), "b")], station: "a" });
    expect(r.dropped.map((d) => [d.entry.key, d.kind, d.heldBy.stationLabel])).toEqual([["SHOPIFY:L2:0", "ORDER", "Poste b"]]);
    expect(r.toPush.map((e) => e.key)).toEqual(["SHOPIFY:L5:0"]);
    expect(r.others.map((e) => [e.key, e.station])).toEqual([["SHOPIFY:L1:0", "b"]]);
  });

  it("the BOX lane reads its pairs as the scan screen stores them", () => {
    expect(boxLane.toItem(entry({ warehouseUnitId: "u-1" }))).toEqual(boxItemOf(entry({ warehouseUnitId: "u-1" })));
    expect(boxLane.parse({ lineId: "l1" })).toBeNull();
    expect(boxLane.parse(entry({ unitIndex: "2" as unknown as number }))).toMatchObject({ unitIndex: 2 });
  });
});
