import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { procurementFromOrderMatch } from "./shopifyOpenUnitProcurement";

const base = {
  shopifyLineItemId: "gid://shopify/LineItem/1",
  stockxOrderNumber: "01-ABC",
  stockxStatus: "Shipped",
  stockxStates: null,
  stockxAwb: "1Z999",
  stockxTrackingUrl: "https://track/1Z999",
  stockxEstimatedDelivery: new Date("2026-12-02T00:00:00Z"),
  stockxLatestEstimatedDelivery: new Date("2026-12-04T00:00:00Z"),
  matchType: "auto",
  localStockLotId: null,
};

describe("procurementFromOrderMatch", () => {
  it("StockX buy in transit keeps tracking + ETA window", () => {
    const p = procurementFromOrderMatch(base, 0);
    expect(p.source).toBe("stockx");
    expect(p.trackingNumber).toBe("1Z999");
    expect(p.etaMin).toBe("2026-12-02T00:00:00.000Z");
    expect(p.etaMax).toBe("2026-12-04T00:00:00.000Z");
  });

  it("local stock lot is reported as local, no supplier tracking needed", () => {
    const p = procurementFromOrderMatch(
      { ...base, localStockLotId: "lot1", stockxStatus: "LOCAL_STOCK", stockxAwb: null },
      0
    );
    expect(p.source).toBe("local");
    expect(p.supplier).toMatch(/local/i);
  });
});
