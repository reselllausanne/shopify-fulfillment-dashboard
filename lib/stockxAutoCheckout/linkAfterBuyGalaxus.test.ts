import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  galaxusOrderFindFirst: vi.fn(),
  matchFindFirst: vi.fn(),
  matchFindUnique: vi.fn(),
  matchUpsert: vi.fn(),
  shopifyClaim: vi.fn(),
  reserve: vi.fn(),
  resolveVariant: vi.fn(),
  linkUnit: vi.fn(),
  reconcile: vi.fn(),
  unitFindFirst: vi.fn(),
  unitUpdateMany: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusOrder: { findFirst: mocks.galaxusOrderFindFirst },
    galaxusStockxMatch: {
      findFirst: mocks.matchFindFirst,
      findUnique: mocks.matchFindUnique,
      upsert: mocks.matchUpsert,
    },
    stxPurchaseUnit: { findFirst: mocks.unitFindFirst, updateMany: mocks.unitUpdateMany },
  },
}));
vi.mock("@/app/lib/stockxCrossChannelClaims", () => ({
  findShopifyOrderMatchClaim: mocks.shopifyClaim,
  buildStockxOrderClaimIndex: vi.fn(async () => ({ byOrderId: new Map(), byOrderNumber: new Map() })),
  findStockxOrderClaim: vi.fn(() => null),
}));
vi.mock("@/galaxus/stx/purchaseUnits", () => ({
  reserveStxPurchaseUnitsForOrder: mocks.reserve,
  resolveSupplierVariantIdForGalaxusLine: mocks.resolveVariant,
  linkOldestPendingStxUnit: mocks.linkUnit,
}));
vi.mock("@/galaxus/orders/galaxusProcurementReconcile", () => ({
  reconcileGalaxusOrderProcurement: mocks.reconcile,
}));

import { linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";

const input = {
  galaxusOrderDbId: "db-1",
  galaxusOrderId: "215509412",
  lineId: "line-1",
  unitIndex: 0,
  productName: "Nike Dunk",
  gtin: "123",
  sizeEU: "42",
  styleId: "DD1391-100",
  sellChf: 150,
  stockxOrderNumber: "03-NEWBUY01",
  supplierCost: 100,
  desiredLane: "STANDARD" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.galaxusOrderFindFirst.mockResolvedValue({
    id: "db-1",
    galaxusOrderId: "215509412",
    orderDate: null,
    currencyCode: "CHF",
    lines: [{ id: "line-1", quantity: 1, unitNetPrice: 1, lineNetAmount: 1, vatRate: 8.1 }],
  });
  mocks.matchFindFirst.mockResolvedValue(null);
  mocks.matchFindUnique.mockResolvedValue(null);
  mocks.matchUpsert.mockResolvedValue({ id: "match-1" });
  mocks.shopifyClaim.mockResolvedValue(null);
  mocks.reserve.mockResolvedValue(undefined);
  mocks.resolveVariant.mockResolvedValue("stx_variant-1");
  mocks.linkUnit.mockResolvedValue({ status: "linked" });
  mocks.reconcile.mockResolvedValue(undefined);
  mocks.unitFindFirst.mockResolvedValue(null);
  mocks.unitUpdateMany.mockResolvedValue({ count: 0 });
});

describe("linkStockxBuyToGalaxus cross-channel guard", () => {
  it("refuses a StockX order already linked to a Shopify line (no upsert, no unit link)", async () => {
    mocks.shopifyClaim.mockResolvedValue({
      id: "om-8047",
      shopifyOrderName: "#8047",
      shopifyLineItemId: "li-8047",
    });
    const res = await linkStockxBuyToGalaxus(input);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already linked to Shopify #8047");
    expect(mocks.matchUpsert).not.toHaveBeenCalled();
    expect(mocks.linkUnit).not.toHaveBeenCalled();
  });

  it("still refuses a StockX order already on another Galaxus line", async () => {
    mocks.matchFindFirst.mockResolvedValue({ galaxusOrderId: "x", galaxusOrderLineId: "other-line" });
    const res = await linkStockxBuyToGalaxus(input);
    expect(res.ok).toBe(false);
    expect(mocks.matchUpsert).not.toHaveBeenCalled();
  });
});

describe("linkStockxBuyToGalaxus re-buy reset", () => {
  it("first link: no reset fields on update or create", async () => {
    const res = await linkStockxBuyToGalaxus(input);
    expect(res.ok).toBe(true);
    const arg = mocks.matchUpsert.mock.calls[0][0];
    expect(arg.update).not.toHaveProperty("stockxAwb");
    expect(arg.create).not.toHaveProperty("stockxAwb");
  });

  it("a different LIVE buy on the unit is never overwritten: the new one is a surplus pair", async () => {
    mocks.matchFindUnique.mockResolvedValue({ stockxOrderNumber: "03-OLDBUY99", stockxStatus: "IN_TRANSIT" });
    const res = await linkStockxBuyToGalaxus(input);
    expect(res).toMatchObject({ ok: false, surplus: true });
    expect(mocks.matchUpsert).not.toHaveBeenCalled();
    expect(mocks.linkUnit).not.toHaveBeenCalled();
  });

  it("new purchase on a unit whose previous StockX order was cancelled: resets awb / chainId / states / trackingUrl", async () => {
    mocks.matchFindUnique.mockResolvedValue({ stockxOrderNumber: "03-OLDBUY99", stockxStatus: "CANCELLED", stockxOrderId: "03-OLDBUY99" });
    const res = await linkStockxBuyToGalaxus(input);
    expect(res.ok).toBe(true);
    const arg = mocks.matchUpsert.mock.calls[0][0];
    expect(arg.update.stockxOrderNumber).toBe("03-NEWBUY01");
    expect(arg.update.stockxAwb).toBeNull();
    expect(arg.update.stockxTrackingUrl).toBeNull();
    expect(arg.update.stockxChainId).toBeNull();
    expect(arg.update.stockxStates).toBe(Prisma.DbNull);
    // create path stays untouched
    expect(arg.create).not.toHaveProperty("stockxChainId");
  });

  it("idempotent re-link of the same order number keeps AWB / chain / states", async () => {
    mocks.matchFindUnique.mockResolvedValue({ stockxOrderNumber: "03-NEWBUY01" });
    await linkStockxBuyToGalaxus(input);
    const arg = mocks.matchUpsert.mock.calls[0][0];
    expect(arg.update).not.toHaveProperty("stockxAwb");
    expect(arg.update).not.toHaveProperty("stockxChainId");
    expect(arg.update).not.toHaveProperty("stockxStates");
    expect(arg.update).not.toHaveProperty("stockxTrackingUrl");
  });
});
