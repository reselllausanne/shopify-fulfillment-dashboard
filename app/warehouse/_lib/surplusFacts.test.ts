import { describe, expect, it } from "vitest";
import type { ScanResult } from "@/app/lib/scanEngine/types";
import { factsFromScan } from "./surplusFacts";

const base: ScanResult = { ok: false, status: "NOT_FOUND", awb: "1Z999", match: null };

describe("factsFromScan", () => {
  it("reads a StockX buy and its Galaxus order", () => {
    const f = factsFromScan({ ...base, stxInboundBuy: { unitId: "u", galaxusOrderDbId: "db", galaxusOrderId: "G1", galaxusOrderNumber: "123", stockxOrderNumber: "81-A", awb: "1Z999", gtin: "4064037123456", deliveryType: null, isDirectDelivery: false, isWarehouse: true, orderCancelledAt: "2026-12-11T00:00:00Z" } });
    expect(f.buy).toEqual({ orderRef: "123", orderKnown: true, orderCancelled: true, stockxOrderNumber: "81-A", awb: "1Z999", gtin: "4064037123456" });
  });

  it("marks a buy without a parent order as unknown", () => {
    const f = factsFromScan({ ...base, stxInboundBuy: { unitId: "u", galaxusOrderDbId: null, galaxusOrderId: "G1", galaxusOrderNumber: null, stockxOrderNumber: "81-A", awb: null, deliveryType: null, isDirectDelivery: false, isWarehouse: false, orderCancelledAt: null } });
    expect(f.buy?.orderKnown).toBe(false);
    expect(f.buy?.orderRef).toBe("G1");
  });

  it("reads barcode orders with their open / cancelled state and reference", () => {
    const order = (o: Record<string, unknown>) => ({ channel: "shopify", lineId: "l", quantity: 1, orderDate: "2026-12-01", recipient: {}, ...o }) as never;
    const f = factsFromScan({ ...base, gtin: { gtin: "4064037123456", productName: "Dunk", totalOpen: 1, openDirect: 0, openWarehouse: 0, orders: [order({ shopifyOrderName: "#1", remaining: 1 }), order({ orderNumber: "G2", remaining: 0, shipped: 1 }), order({ shopifyOrderName: "#3", remaining: 1, cancelledAt: "2026-12-02" })] } });
    expect(f.barcode?.orders).toEqual([
      { orderRef: "#1", open: true, cancelled: false },
      { orderRef: "G2", open: false, cancelled: false },
      { orderRef: "#3", open: false, cancelled: true },
    ]);
  });

  it("reads the live StockX lookup and the inbound package", () => {
    const f = factsFromScan({ ...base, stockxLive: { found: true, stockxOrderNumber: "81-L", galaxusLinked: { galaxusOrderId: "G" } }, shopifyAwbFallback: { status: "none", package: { awb: "1Z999", sku: "S", sizeEU: "42", productName: "P", stockxOrderNumber: "81-P" } } });
    expect(f.live).toEqual({ stockxOrderNumber: "81-L", claimed: true });
    expect(f.inbound).toEqual({ awb: "1Z999", sku: "S", size: "42", productName: "P", stockxOrderNumber: "81-P", matched: false });
    expect(factsFromScan({ ...base, stockxLive: { found: false } }).live).toBeNull();
  });
});
