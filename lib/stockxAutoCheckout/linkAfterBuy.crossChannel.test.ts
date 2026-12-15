import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  omFindFirst: vi.fn(),
  omFindUnique: vi.fn(),
  omUpsert: vi.fn(),
  omUpdate: vi.fn(),
  claimIndex: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    orderMatch: {
      findFirst: mocks.omFindFirst,
      findUnique: mocks.omFindUnique,
      upsert: mocks.omUpsert,
      update: mocks.omUpdate,
    },
  },
}));
vi.mock("@/app/lib/stockxCrossChannelClaims", async () => {
  const actual = await vi.importActual<typeof import("@/app/lib/stockxCrossChannelClaims")>(
    "@/app/lib/stockxCrossChannelClaims"
  );
  return { ...actual, buildStockxOrderClaimIndex: mocks.claimIndex };
});
vi.mock("@/app/lib/notifications/stockxEmail", () => ({
  sendPurchaseConfirmedEmailForMatch: vi.fn().mockResolvedValue({ skipped: true }),
}));
vi.mock("@/lib/stockxAutoCheckout/enrichAfterLink", () => ({
  enrichOrderMatchFromStockxOrderNumber: vi.fn().mockResolvedValue({ ok: true, reason: null }),
}));
vi.mock("@/lib/stockxDelayRebuy/sendCustomer", () => ({ sendCustomerDelayMail: vi.fn() }));
vi.mock("@/shopify/orders/setSupplierMetafields", () => ({
  setSupplierOrderMetafields: vi.fn().mockResolvedValue({ ok: true }),
  markOrderMatchMetafieldsSynced: vi.fn(),
}));

import {
  createEmptyStockxOrderClaimIndex,
  registerStockxOrderClaim,
} from "@/app/lib/stockxCrossChannelClaims";
import { linkStockxBuyToShopify } from "@/lib/stockxAutoCheckout/linkAfterBuy";

const input = {
  shopifyOrderId: "gid://shopify/Order/1",
  shopifyOrderName: "#8047",
  shopifyLineItemId: "li-1",
  shopifyProductTitle: "Nike Dunk",
  shopifySku: "DD1391-100",
  shopifySizeEU: "42",
  shopifyTotalPrice: 150,
  stockxOrderNumber: "03-BUY00001",
  supplierCost: 100,
  desiredLane: "STANDARD" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.omFindFirst.mockResolvedValue(null);
  mocks.omFindUnique.mockResolvedValue(null);
  mocks.omUpsert.mockResolvedValue({ id: "om-1", customerTrackingToken: "tok" });
  mocks.claimIndex.mockResolvedValue(createEmptyStockxOrderClaimIndex());
});

describe("linkStockxBuyToShopify vs Galaxus / Decathlon claims", () => {
  it("refuses a StockX order already claimed by Galaxus (no OrderMatch written)", async () => {
    const idx = createEmptyStockxOrderClaimIndex();
    registerStockxOrderClaim(idx, {
      channel: "galaxus",
      matchId: "gx-1",
      stockxOrderId: null,
      stockxOrderNumber: "03-BUY00001",
    });
    mocks.claimIndex.mockResolvedValue(idx);
    const res = await linkStockxBuyToShopify(input);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("already linked on galaxus");
    expect(mocks.omUpsert).not.toHaveBeenCalled();
  });

  it("a Shopify-channel claim (own line) does not block the link", async () => {
    const idx = createEmptyStockxOrderClaimIndex();
    registerStockxOrderClaim(idx, {
      channel: "shopify",
      matchId: "om-1",
      stockxOrderId: null,
      stockxOrderNumber: "03-BUY00001",
    });
    mocks.claimIndex.mockResolvedValue(idx);
    const res = await linkStockxBuyToShopify(input);
    expect(res.ok).toBe(true);
    expect(mocks.omUpsert).toHaveBeenCalledTimes(1);
  });

  it("another Shopify line on the same number is still refused by the existing check", async () => {
    mocks.omFindFirst.mockResolvedValue({ shopifyOrderName: "#7000", shopifyLineItemId: "li-9" });
    const res = await linkStockxBuyToShopify(input);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("#7000");
    expect(mocks.omUpsert).not.toHaveBeenCalled();
  });
});
