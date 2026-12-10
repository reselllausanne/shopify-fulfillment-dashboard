import { describe, expect, it } from "vitest";
import { findDuplicate, fromServer, reconcile } from "../session";
import type { PackingSessionEntry, SharedCartonEntry } from "../types";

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
  entry: e,
});

describe("duplicates in a session", () => {
  it("same unit of the same line, same shelf pair, same label: one pair, one carton", () => {
    const held = [entry({ warehouseUnitId: "u-1", labelCode: "u-1-CH01" })];
    expect(findDuplicate(held, entry())).not.toBeNull();
    expect(findDuplicate(held, entry({ lineId: "l9", warehouseUnitId: "u-1" }))).not.toBeNull();
    expect(findDuplicate(held, entry({ lineId: "l9", labelCode: "u-1-CH01" }))).not.toBeNull();
    expect(findDuplicate(held, entry({ lineId: "l9", warehouseUnitId: "u-2", labelCode: "u-2-CH01" }))).toBeNull();
    expect(findDuplicate(held, entry({ unitIndex: 1 }))).toBeNull();
    expect(findDuplicate([entry({ warehouseUnitId: null })], entry({ lineId: "l9", warehouseUnitId: null }))).toBeNull();
  });
});

describe("this browser's copy meets the server's list", () => {
  it("lists this station's pairs and the others' apart, the others carrying who holds them", () => {
    const mineOnServer = shared(entry({ lineId: "l1" }), "a");
    const theirs = shared(entry({ lineId: "l2" }), "b");
    const r = reconcile({ local: [], server: [mineOnServer, theirs], station: "a" });
    expect(r.mine.map((e) => [e.lineId, e.serverId, e.station])).toEqual([["l1", "row-l1-0", undefined]]);
    expect(r.others.map((e) => [e.lineId, e.serverId, e.station, e.stationLabel])).toEqual([["l2", "row-l2-0", "b", "Poste b"]]);
  });

  it("drops a synced pair the server no longer lists (sent or taken out elsewhere)", () => {
    const r = reconcile({ local: [{ ...entry({ lineId: "gone" }), serverId: "row-gone" }], server: [], station: "a" });
    expect(r.mine).toEqual([]);
    expect(r.toPush).toEqual([]);
  });

  it("sends a pair only this browser knows, unless the server already has it or another station holds it", () => {
    const fresh = entry({ lineId: "fresh" });
    const already = entry({ lineId: "l1" });
    const taken = entry({ lineId: "l2" });
    const r = reconcile({ local: [fresh, already, taken], server: [shared(already, "a"), shared(taken, "b")], station: "a" });
    expect(r.toPush.map((e) => e.lineId)).toEqual(["fresh"]);
    expect(r.dropped.map((d) => [d.entry.lineId, d.heldBy.stationLabel])).toEqual([["l2", "Poste b"]]);
    expect(r.mine.map((e) => e.lineId)).toEqual(["l1", "fresh"]);
  });

  it("another station's pair holding the same shelf pair or label also drops the offline one", () => {
    const offline = entry({ lineId: "l9", warehouseUnitId: "u-1" });
    const theirs = shared(entry({ lineId: "l1", warehouseUnitId: "u-1" }), "b");
    expect(reconcile({ local: [offline], server: [theirs], station: "a" }).dropped).toHaveLength(1);
  });

  it("restores the shelf pair and the label from the server's columns, and never carries the station of another carton into one's own", () => {
    const row = shared(entry({ warehouseUnitId: undefined, labelCode: undefined }), "a");
    row.unitId = "u-7";
    row.labelCode = "u-7-CH01";
    expect(fromServer(row, "a")).toMatchObject({ warehouseUnitId: "u-7", labelCode: "u-7-CH01", serverId: row.id });
    expect(fromServer(row, "a")).not.toHaveProperty("station");
    expect(fromServer(row, "z")).toMatchObject({ station: "a", stationLabel: "Poste a" });
  });
});
