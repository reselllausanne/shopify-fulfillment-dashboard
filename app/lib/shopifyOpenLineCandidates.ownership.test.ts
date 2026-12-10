import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  omMany: vi.fn(),
  gxFirst: vi.fn(),
  stxFirst: vi.fn(),
  dcFirst: vi.fn(),
  liveSearch: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    orderMatch: { findMany: mocks.omMany },
    galaxusStockxMatch: { findFirst: mocks.gxFirst },
    stxPurchaseUnit: { findFirst: mocks.stxFirst },
    decathlonStockxMatch: { findFirst: mocks.dcFirst },
    shopifyOrder: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("@/lib/shopifyFulfillment", () => ({
  fetchOrderFulfillmentMap: vi.fn(),
  fetchOrderShippingInfo: vi.fn(),
}));
vi.mock("@/lib/shopifyOrderOpenSiblings", () => ({ listAllOpenUnits: vi.fn() }));
vi.mock("@/lib/shopifyOpenOrdersBySku", () => ({
  searchLiveOpenShopifyLinesBySkus: mocks.liveSearch,
}));

import {
  loadStockxOrderNumberOwnership,
  resolveVerifiedShopifyAwbFallback,
} from "@/app/lib/shopifyOpenLineCandidates";

const pkg = {
  awb: "1ZTEST",
  sku: "DJ5718-001",
  sizeEU: "42",
  productName: "Nike",
  purchaseDate: "2026-09-12T15:00:00.000Z",
  stockxOrderNumber: "03-PKG00001",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.omMany.mockResolvedValue([]);
  mocks.gxFirst.mockResolvedValue(null);
  mocks.stxFirst.mockResolvedValue(null);
  mocks.dcFirst.mockResolvedValue(null);
  mocks.liveSearch.mockResolvedValue([]);
});

describe("loadStockxOrderNumberOwnership", () => {
  it("collects Shopify line ids and Galaxus / Decathlon flags from the three tables", async () => {
    mocks.omMany.mockResolvedValue([{ shopifyLineItemId: "li-1" }, { shopifyLineItemId: " " }]);
    mocks.stxFirst.mockResolvedValue({ id: "unit-1" });
    const own = await loadStockxOrderNumberOwnership("03-PKG00001");
    expect(own).toEqual({ shopifyLineItemIds: ["li-1"], galaxus: true, decathlon: false });
  });

  it("empty number: nothing owned, no query", async () => {
    expect(await loadStockxOrderNumberOwnership("  ")).toEqual({
      shopifyLineItemIds: [],
      galaxus: false,
      decathlon: false,
    });
    expect(mocks.omMany).not.toHaveBeenCalled();
  });
});

describe("resolveVerifiedShopifyAwbFallback", () => {
  it("number claimed by Galaxus: none with reason, Shopify hints never loaded (no SKU+size fallback)", async () => {
    mocks.gxFirst.mockResolvedValue({ id: "gx-1" });
    const res = await resolveVerifiedShopifyAwbFallback(pkg);
    expect(res).toEqual({ status: "none", reason: "stockx_order_number_claimed_galaxus" });
    expect(mocks.liveSearch).not.toHaveBeenCalled();
  });

  it("number claimed by Decathlon: none with reason", async () => {
    mocks.dcFirst.mockResolvedValue({ id: "dc-1" });
    const res = await resolveVerifiedShopifyAwbFallback(pkg);
    expect(res).toEqual({ status: "none", reason: "stockx_order_number_claimed_decathlon" });
  });

  it("number unknown everywhere: goes on to SKU+size discovery (none here: no hints)", async () => {
    const res = await resolveVerifiedShopifyAwbFallback(pkg);
    expect(res).toEqual({ status: "none" });
    expect(mocks.liveSearch).toHaveBeenCalledTimes(1);
  });
});
