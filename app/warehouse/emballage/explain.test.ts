import { describe, expect, it } from "vitest";
import type { ScanResult } from "@/app/lib/scanEngine/types";
import { explainNothing, oldestGalaxusTarget } from "./explain";

const base: ScanResult = { ok: false, status: "NOT_FOUND", awb: "x", match: null };
const order = (o: Record<string, unknown>) => ({ channel: "galaxus", lineId: "l", quantity: 1, remaining: 1, orderDate: "2026-12-01T00:00:00Z", recipient: {}, ...o }) as never;
const withOrders = (orders: unknown[]): ScanResult => ({ ...base, gtin: { gtin: "123", totalOpen: 1, openDirect: 1, openWarehouse: 1, orders: orders as never } });

describe("oldestGalaxusTarget", () => {
  it("gives the pair to the customer order before the warehouse carton", () => {
    expect(oldestGalaxusTarget(withOrders([order({ isDirectDelivery: true, orderDate: "2026-12-05" }), order({ isDirectDelivery: false, orderDate: "2026-12-02" })])).to).toBe("DIRECT");
    expect(oldestGalaxusTarget(withOrders([order({ isDirectDelivery: true, orderDate: "2026-12-01" }), order({ isDirectDelivery: false, orderDate: "2026-12-02" })])).to).toBe("DIRECT");
  });

  it("ignores shipped and cancelled lines", () => {
    expect(oldestGalaxusTarget(withOrders([order({ isDirectDelivery: false, orderDate: "2026-11-01", remaining: 0 }), order({ isDirectDelivery: true, orderDate: "2026-12-05" })])).to).toBe("DIRECT");
    expect(oldestGalaxusTarget(withOrders([order({ isDirectDelivery: true, orderDate: "2026-11-01", cancelledAt: "2026-11-02" }), order({ isDirectDelivery: false, orderDate: "2026-12-05" })])).to).toBe("BOX");
  });
});

describe("explainNothing", () => {
  it("says every order of the barcode is shipped", () => {
    const e = explainNothing(withOrders([order({ channel: "shopify", shopifyOrderName: "#8045", remaining: 0, shipped: 1, warehouseMarkedShippedAt: "2026-12-05T10:00:00Z" })]), "123", null);
    expect(e.title).toMatch(/plus rien à expédier/);
    expect(e.lines[0]).toMatch(/Shopify #8045.*déjà expédiée/);
  });

  it("says a StockX parcel has no customer order", () => {
    const e = explainNothing({ ...base, stxInboundBuy: { unitId: "u", galaxusOrderDbId: null, galaxusOrderId: null, galaxusOrderNumber: null, stockxOrderNumber: "81-ABC", awb: "1Z", deliveryType: null, isDirectDelivery: false, isWarehouse: false, orderCancelledAt: null } }, "1Z", null);
    expect(e.title).toMatch(/lié à aucune commande client/);
  });

  it("uses the order book's words when it knows the code", () => {
    expect(explainNothing(base, "ABC123", "Rien à expédier pour ce code : #8045 · expédiée.").title).toMatch(/#8045/);
  });

  it("says an unknown barcode is unknown", () => {
    expect(explainNothing(base, "4064037123456", null).title).toMatch(/Aucune commande à expédier/);
  });
});
