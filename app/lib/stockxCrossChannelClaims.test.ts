import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decathlon: vi.fn(),
  galaxus: vi.fn(),
  stxUnit: vi.fn(),
  orderMatchMany: vi.fn(),
  orderMatchFirst: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    decathlonStockxMatch: { findMany: mocks.decathlon },
    galaxusStockxMatch: { findMany: mocks.galaxus },
    stxPurchaseUnit: { findMany: mocks.stxUnit },
    orderMatch: { findMany: mocks.orderMatchMany, findFirst: mocks.orderMatchFirst },
  },
}));

import {
  buildStockxOrderClaimIndex,
  findShopifyOrderMatchClaim,
  findStockxOrderClaim,
} from "@/app/lib/stockxCrossChannelClaims";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decathlon.mockResolvedValue([]);
  mocks.galaxus.mockResolvedValue([]);
  mocks.stxUnit.mockResolvedValue([]);
  mocks.orderMatchMany.mockResolvedValue([]);
  mocks.orderMatchFirst.mockResolvedValue(null);
});

describe("buildStockxOrderClaimIndex includes Shopify OrderMatch", () => {
  it("indexes a StockX order linked to a Shopify line (by number and by id)", async () => {
    mocks.orderMatchMany.mockResolvedValue([
      { id: "om-1", stockxOrderNumber: "03-AAAA1111", stockxOrderId: "ord-1" },
    ]);
    const index = await buildStockxOrderClaimIndex({
      stockxOrderNumbers: ["03-AAAA1111"],
      stockxOrderIds: ["ord-1"],
    });
    expect(mocks.orderMatchMany).toHaveBeenCalledTimes(1);
    const byNum = findStockxOrderClaim(index, null, "03-AAAA1111");
    expect(byNum).toMatchObject({ channel: "shopify", matchId: "om-1" });
    const byId = findStockxOrderClaim(index, "ord-1", null);
    expect(byId?.channel).toBe("shopify");
  });

  it("a Galaxus-side lookup finds the Shopify claim, so the Galaxus link must be refused", async () => {
    mocks.orderMatchMany.mockResolvedValue([
      { id: "om-8047", stockxOrderNumber: "03-SHOP8047", stockxOrderId: null },
    ]);
    const index = await buildStockxOrderClaimIndex({ stockxOrderNumbers: ["03-SHOP8047"] });
    const claim = findStockxOrderClaim(index, "any-id", "03-SHOP8047");
    expect(claim).not.toBeNull();
    expect(claim?.channel).toBe("shopify");
  });

  it("ignores synthetic / manual OrderMatch refs (not StockX orders)", async () => {
    mocks.orderMatchMany.mockResolvedValue([
      { id: "om-x", stockxOrderNumber: "LOCAL-123", stockxOrderId: null },
      { id: "om-y", stockxOrderNumber: "ESS-9", stockxOrderId: null },
    ]);
    const index = await buildStockxOrderClaimIndex({ stockxOrderNumbers: ["LOCAL-123", "ESS-9"] });
    expect(findStockxOrderClaim(index, null, "LOCAL-123")).toBeNull();
    expect(findStockxOrderClaim(index, null, "ESS-9")).toBeNull();
  });

  it("keeps Galaxus / Decathlon claims and does not query without keys", async () => {
    mocks.galaxus.mockResolvedValue([{ id: "g1", stockxOrderNumber: "03-GGGG", stockxOrderId: null }]);
    mocks.decathlon.mockResolvedValue([{ id: "d1", stockxOrderNumber: "03-DDDD", stockxOrderId: null }]);
    const index = await buildStockxOrderClaimIndex({ stockxOrderNumbers: ["03-GGGG", "03-DDDD"] });
    expect(findStockxOrderClaim(index, null, "03-GGGG")?.channel).toBe("galaxus");
    expect(findStockxOrderClaim(index, null, "03-DDDD")?.channel).toBe("decathlon");

    mocks.orderMatchMany.mockClear();
    await buildStockxOrderClaimIndex({});
    expect(mocks.orderMatchMany).not.toHaveBeenCalled();
  });
});

describe("findShopifyOrderMatchClaim", () => {
  it("returns the owning Shopify line", async () => {
    mocks.orderMatchFirst.mockResolvedValue({
      id: "om-1",
      shopifyOrderName: "#8047",
      shopifyLineItemId: "li-1",
    });
    const claim = await findShopifyOrderMatchClaim({ stockxOrderNumber: "03-AAAA1111" });
    expect(claim).toEqual({ id: "om-1", shopifyOrderName: "#8047", shopifyLineItemId: "li-1" });
    expect(mocks.orderMatchFirst.mock.calls[0][0].where).toEqual({ stockxOrderNumber: "03-AAAA1111" });
  });

  it("returns null for unknown, empty and synthetic refs without hitting the DB when pointless", async () => {
    expect(await findShopifyOrderMatchClaim({ stockxOrderNumber: "03-NONE" })).toBeNull();
    expect(await findShopifyOrderMatchClaim({})).toBeNull();
    mocks.orderMatchFirst.mockClear();
    expect(await findShopifyOrderMatchClaim({ stockxOrderNumber: "LOCAL-1" })).toBeNull();
    expect(mocks.orderMatchFirst).not.toHaveBeenCalled();
  });
});
