import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ upsert: vi.fn(), details: vi.fn(), graphql: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    orderMatch: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      upsert: m.upsert,
    },
  },
}));
vi.mock("@/app/lib/stockxCrossChannelClaims", () => ({
  buildStockxOrderClaimIndex: vi.fn().mockResolvedValue({}),
  findStockxOrderClaim: () => null,
}));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: m.graphql }));
vi.mock("@/shopify/orders/setSupplierMetafields", () => ({
  setSupplierOrderMetafields: vi.fn().mockResolvedValue({ ok: false }),
  markOrderMatchMetafieldsSynced: vi.fn(),
}));
vi.mock("@/shopify/orders/emailMediumCandidates", () => ({ emailShopifyStockxMediumCandidates: vi.fn() }));
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/galaxus/stx/stockxClient")>()),
  fetchStockxBuyOrderDetailsFull: m.details,
}));

import * as mod from "@/shopify/orders/autoLinkStockxBuys";

const sold = new Date(Date.now() - 2 * 86_400_000).toISOString();
const bought = new Date(Date.now() - 86_400_000).toISOString();
const buy = {
  chainId: "c1", orderId: "o1", orderNumber: "03-PAID1", creationDate: bought, purchaseDate: bought,
  amount: 100, currencyCode: "CHF", localizedSizeTitle: "EU 42", localizedSizeType: "EU",
  state: { statusKey: "PENDING", statusTitle: "Pending" },
  productVariant: {
    id: "v1", traits: { size: "42" },
    product: { title: "Nike Dunk Low Retro White Black Panda", name: "Nike Dunk Low Retro White Black Panda", styleId: "DD1391-100", urlKey: "nike-dunk-low" },
  },
};
const orders = {
  data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [{ node: {
    id: "gid://shopify/Order/1", name: "#1", createdAt: sold, displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED", cancelledAt: null, customer: null,
    lineItems: { edges: [{ node: {
      id: "gid://shopify/LineItem/11", title: "Nike Dunk Low Retro White Black Panda", variantTitle: "42", sku: "DD1391-100",
      quantity: 1, currentQuantity: 1, originalUnitPriceSet: { shopMoney: { amount: "200", currencyCode: "CHF" } },
      image: null, variant: { selectedOptions: [{ name: "Size", value: "42" }] },
    } }] },
  } }] } },
};

describe("Shopify auto-link cost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.graphql.mockResolvedValue({ ok: true, ...orders });
    m.upsert.mockResolvedValue({ id: "om1" });
  });
  const link = () => mod.runShopifyStockxAutoLinkSweep({ token: "t", prefetchedBuys: [buy as any] });

  it("records the amount paid and the margin that follows", async () => {
    m.details.mockResolvedValue({ order: { payment: { settledAmount: { value: "128.13", currency: "CHF" } } } });
    expect((await link()).linked).toBe(1);
    expect(m.details).toHaveBeenCalledWith("t", { chainId: "c1", orderId: "o1" });
    expect(m.upsert.mock.calls[0][0].create).toMatchObject({ supplierCost: 128.13, marginAmount: 71.87 });
  });
  it("records the all-in estimate when the order page is refused", async () => {
    m.details.mockRejectedValue(new Error("429"));
    await link();
    expect(m.upsert.mock.calls[0][0].create).toMatchObject({ supplierCost: 127.5, marginAmount: 72.5 });
  });
});
