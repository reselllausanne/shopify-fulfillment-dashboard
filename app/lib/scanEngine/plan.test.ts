import { describe, expect, it } from "vitest";
import { planScan } from "./plan";
import type { ScanResult } from "./types";

const base = (o: Partial<ScanResult>): ScanResult => ({ ok: false, status: "NOT_FOUND", awb: "1Z999AA10123456784", match: null, ...o }) as ScanResult;
const kinds = (s: ScanResult, auto = true) => planScan(s, { allowAutoActions: auto }).map((a) => a.kind);

describe("planScan: the /scan decision, step by step", () => {
  it("a typed search never acts", () => {
    expect(kinds(base({ ok: true, status: "FOUND", match: { shopifyOrderId: "1", shopifyLineItemId: "2" } }), false)).toEqual([]);
  });

  it("an inbound StockX parcel for home goes to the return label (the carton route is still asked, quietly)", () => {
    expect(kinds(base({ inboundHome: { routeId: "r", stockxOrderNumber: "S1" } }))).toEqual(["RETURN_HOME", "PACK_BOX"]);
  });

  it("Shopify AWB match: fulfill the scanned line, unit selection left to the route", () => {
    const [a] = planScan(base({ ok: true, status: "FOUND", match: { shopifyOrderId: "gid://shopify/Order/1", shopifyLineItemId: "gid://shopify/LineItem/2" } }), { allowAutoActions: true });
    expect(a).toMatchObject({ kind: "SHOPIFY_FULFILL", source: "awb", gtinFulfill: false, unitSelectionConfirmed: false, target: { channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/2" } });
  });

  it("Galaxus direct AWB: the scanned line only, with the order's open pairs for the picker", () => {
    const s = base({ ok: true, galaxus: { orderId: "G1", orderDbId: "db1", lineId: "L1", isDirectDelivery: true, openUnits: [{ lineItemId: "L1", title: "A", remainingQuantity: 1 }, { lineItemId: "L2", title: "B", remainingQuantity: 1 }] } });
    const actions = planScan(s, { allowAutoActions: true });
    expect(actions.map((a) => a.kind)).toEqual(["GALAXUS_DIRECT", "PACK_BOX"]);
    expect(actions[1]).toMatchObject({ mainScanHandled: true });
    expect(actions[0]).toMatchObject({ source: "awb", orderDbId: "db1", lineId: "L1", target: { channel: "GALAXUS_DIRECT", lineRef: "L1" } });
  });

  it("an active inbound buy blocks the stale Shopify match and packs a warehouse pair", () => {
    const s = base({
      ok: true,
      match: { shopifyOrderId: "1", shopifyLineItemId: "2" },
      stxInboundBuy: { unitId: "u", galaxusOrderDbId: "g", galaxusOrderId: "G", galaxusOrderNumber: null, stockxOrderNumber: null, awb: null, deliveryType: "warehouse_delivery", isDirectDelivery: false, isWarehouse: true, orderCancelledAt: null },
    });
    expect(kinds(s)).toEqual(["PACK_BOX"]);
  });

  it("an inbound buy for a direct order ships that pair only, never the carton", () => {
    const s = base({
      stxInboundBuy: { unitId: "u", galaxusOrderDbId: "g", galaxusOrderId: "G", galaxusOrderNumber: null, stockxOrderNumber: null, awb: null, lineId: "L9", deliveryType: "direct", isDirectDelivery: true, isWarehouse: false, orderCancelledAt: null },
    });
    const actions = planScan(s, { allowAutoActions: true });
    expect(actions.map((a) => a.kind)).toEqual(["GALAXUS_DIRECT"]);
    expect(actions[0]).toMatchObject({ source: "inbound", lineId: "L9" });
  });

  it("GTIN fallback: oldest open order of the channel the server chose", () => {
    const gtin = { gtin: "4006381333931", totalOpen: 1, openDirect: 0, openWarehouse: 0, orders: [] };
    expect(planScan(base({ gtin: { ...gtin, autoChannel: "shopify", autoShopify: { shopifyOrderId: "1", shopifyLineItemId: "2", unitSelection: null } } }), { allowAutoActions: true })[0]).toMatchObject({
      kind: "SHOPIFY_FULFILL",
      source: "gtin",
      gtinFulfill: true,
      unitSelectionConfirmed: true,
    });
    expect(planScan(base({ gtin: { ...gtin, autoChannel: "decathlon", autoDecathlon: { orderId: "D1", orderDbId: "d", lineId: "l", quantity: 1 } } }), { allowAutoActions: true })[0]).toMatchObject({
      kind: "DECATHLON_SHIP",
      trackingNumber: "",
    });
    const direct = planScan(base({ gtin: { ...gtin, openDirect: 1, autoChannel: "galaxus_direct", autoDirectOrderDbId: "db", autoDirectLineId: "L", autoDirectRemaining: 1 } }), { allowAutoActions: true });
    expect(direct.map((a) => a.kind)).toEqual(["GALAXUS_DIRECT"]);
  });

  it("GTIN open in warehouse and direct: the person chooses, nothing is packed by itself", () => {
    expect(kinds(base({ gtin: { gtin: "4006381333931", totalOpen: 2, openDirect: 1, openWarehouse: 1, requiresChannelChoice: true, orders: [] } }))).toEqual(["CHANNEL_CHOICE"]);
  });

  it("GTIN of an already-shipped Decathlon line: documents again", () => {
    expect(kinds(base({ gtin: { gtin: "4006381333931", totalOpen: 0, openDirect: 0, openWarehouse: 0, orders: [], autoDecathlonReprint: { orderId: "D1", orderDbId: "d", shipmentId: "s" } } }))).toEqual(["DECATHLON_REPRINT", "PACK_BOX"]);
  });

  it("Decathlon: a cancelled order is never shipped", () => {
    const actions = planScan(base({ decathlon: { orderId: "D1", orderDbId: "d", orderState: "CANCELED", lineId: "l", quantity: 1 } }), { allowAutoActions: true });
    expect(actions[0]).toMatchObject({ kind: "NOTICE", tone: "warn" });
    expect(actions.some((a) => a.kind === "DECATHLON_SHIP")).toBe(false);
  });

  it("Galaxus warehouse shipment AWB: its label again, unless an inbound buy holds the code", () => {
    expect(planScan(base({ galaxus: { orderId: "G", orderDbId: "g", source: "galaxus_warehouse_shipment", warehouseShipment: { shipmentId: "s1" } } }), { allowAutoActions: true })[0]).toMatchObject({
      kind: "GALAXUS_WAREHOUSE_SHIPMENT",
      reprint: true,
    });
  });

  it("nothing matched: the code is still tried as a warehouse pair", () => {
    expect(kinds(base({}))).toEqual(["PACK_BOX"]);
    expect(planScan(base({}), { allowAutoActions: true })[0]).toMatchObject({ mainScanHandled: false });
  });
});
