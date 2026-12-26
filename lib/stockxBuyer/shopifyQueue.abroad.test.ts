import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, cacheFile, orderByName, verdicts, ntfy, graphql } = vi.hoisted(() => ({
  prismaMock: {
    shopifyOrder: { findMany: vi.fn() },
    orderMatch: { findMany: vi.fn(), findFirst: vi.fn() },
    marketplaceReturn: { findMany: vi.fn() },
    shopifySyncState: { findMany: vi.fn() },
    savAction: { findMany: vi.fn() },
  },
  cacheFile: { value: {} as Record<string, any> },
  orderByName: vi.fn(),
  verdicts: vi.fn(),
  ntfy: vi.fn(),
  graphql: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: (...a: any[]) => graphql(...a) }));
vi.mock("@/lib/stockxBuyer/ledger", () => ({ BUYER_DIR: "/tmp/buyer", readJson: async () => cacheFile.value, writeJsonAtomic: async (_p: string, v: any) => void (cacheFile.value = v) }));
vi.mock("@/lib/stockxBuyer/ownedStock", () => ({ loadOwnedStockIndex: async () => null, ownedStockBlocks: () => false }));
vi.mock("@/lib/stockxBuyer/verdictStore", () => ({ recordVerdict: async (...a: any[]) => verdicts(...a) }));
vi.mock("@/lib/notify/ntfy", () => ({ notifyNtfy: async (...a: any[]) => ntfy(...a) }));
vi.mock("@/app/api/shopify/order-by-name/route", () => ({ POST: async (req: Request) => orderByName(await req.json()) }));

import { buildShopifyJobs, shipsOutsideAutoBuy } from "./shopifyQueue";

const since = new Date("2026-12-01");
const address = (country: string | null) => ({ data: { order: { shippingAddress: country ? { countryCodeV2: country } : null } } });
const build = (only?: Set<string>) => buildShopifyJobs({ since, only: only ?? null });

beforeEach(() => {
  vi.clearAllMocks();
  cacheFile.value = {};
  prismaMock.orderMatch.findMany.mockResolvedValue([]);
  prismaMock.orderMatch.findFirst.mockResolvedValue(null);
  prismaMock.marketplaceReturn.findMany.mockResolvedValue([]);
  prismaMock.savAction.findMany.mockResolvedValue([]);
  prismaMock.shopifySyncState.findMany.mockResolvedValue([{ product: { urlKey: "nike-zoom-vomero-roam" } }]);
  prismaMock.shopifyOrder.findMany.mockResolvedValue([
    { shopifyOrderId: "gid://shopify/Order/9", orderName: "#9001", createdAt: new Date("2026-12-20T10:00:00Z"), netSalesChf: 150, financialStatus: "PAID", refundedAmountChf: 0, totalSalesChf: 150 },
  ]);
  orderByName.mockImplementation(() => new Response(JSON.stringify({ lineItems: [{ lineItemId: "gid://shopify/LineItem/1", title: "Nike Zoom Vomero Roam", sku: "FV2295-002-39", productId: "gid://shopify/Product/1", sizeEU: "39", quantity: 1, price: "150", currencyCode: "CHF" }] })));
});

describe("shipsOutsideAutoBuy", () => {
  it("only Switzerland and Liechtenstein, and orders without an address, are bought automatically", () => {
    expect(["CH", "LI", "ch", null, undefined, ""].map(shipsOutsideAutoBuy)).toEqual([false, false, false, false, false, false]);
    expect(["FR", "DE", "AT", "GB"].map(shipsOutsideAutoBuy)).toEqual([true, true, true, true]);
  });
});

describe("buildShopifyJobs and orders delivered abroad", () => {
  it("queues a Swiss order", async () => {
    graphql.mockResolvedValue(address("CH"));
    expect((await build()).map((j) => j.orderName)).toEqual(["#9001"]);
    expect(ntfy).not.toHaveBeenCalled();
  });

  it("never queues a French order: problem list and one alert instead", async () => {
    graphql.mockResolvedValue(address("FR"));
    expect(await build()).toEqual([]);
    expect(verdicts).toHaveBeenCalledWith(expect.objectContaining({ orderRef: "#9001", status: "needs_review", reason: "abroad_by_hand", detail: "Livraison FR" }));
    expect(ntfy).toHaveBeenCalledTimes(1);
  });

  it("reads the country once, then keeps it with the order lines", async () => {
    graphql.mockResolvedValue(address("CH"));
    await build();
    await build();
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("an order read before this check existed gets its country too", async () => {
    graphql.mockResolvedValue(address("FR"));
    cacheFile.value = { "#9001": { at: Date.now(), lines: [{ lineItemId: "gid://shopify/LineItem/1", title: "Nike Zoom Vomero Roam", sku: "FV2295-002-39", productId: "gid://shopify/Product/1", sizeEU: "39", express: false, skip: false, saleChf: 150 }] } };
    expect(await build()).toEqual([]);
    expect(orderByName).not.toHaveBeenCalled();
    expect(cacheFile.value["#9001"].shipCountry).toBe("FR");
  });

  it("waits for the next cycle when Shopify does not answer, and does not remember it", async () => {
    graphql.mockRejectedValueOnce(new Error("throttled"));
    expect(await build()).toEqual([]);
    expect(verdicts).not.toHaveBeenCalled();
    graphql.mockResolvedValue(address("CH"));
    expect(await build()).toHaveLength(1);
  });

  it("a run started on that order by hand buys it", async () => {
    expect(await build(new Set(["#9001"]))).toHaveLength(1);
    expect(graphql).not.toHaveBeenCalled();
  });
});

describe("a line the SAV cancelled and refunded", () => {
  it("is never bought, even while the cached order still lists it", async () => {
    graphql.mockResolvedValue(address("CH"));
    expect(await build()).toHaveLength(1);
    prismaMock.savAction.findMany.mockResolvedValue([{ lineId: "1" }]);
    expect(await build()).toEqual([]);
    expect(prismaMock.savAction.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { action: "CANCEL", status: "DONE", orderName: { in: ["#9001"] } } }));
  });
  it("leaves the other lines of the order to be bought", async () => {
    graphql.mockResolvedValue(address("CH"));
    prismaMock.savAction.findMany.mockResolvedValue([{ lineId: "2" }]);
    expect(await build()).toHaveLength(1);
  });
});

describe("buildShopifyJobs and an exchange bought by hand", () => {
  const file = (customerExchange: Record<string, unknown>) => ({ externalOrderId: "#9001", rawJson: { customerExchange: { intent: "exchange", state: "released", releasedAt: "2026-12-26T09:00:00Z", lines: [{ replacementVariantId: "v39", replacementSku: "FV2295-002-39" }], ...customerExchange } } });

  it("never bought at the StockX price: problem list and one alert; a plain exchange is bought", async () => {
    graphql.mockResolvedValue(address("CH"));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([file({ buyByHand: true, lines: [{ replacementVariantId: "v39", replacementSku: "FV2295-002-39", purchase: { source: "GOAT", chf: 205.93, url: "https://goat.com/x" } }] })]);
    expect(await build()).toEqual([]);
    expect(ntfy.mock.calls[0][0]).toMatchObject({ click: "https://goat.com/x", message: expect.stringContaining("≈ 206 CHF sur GOAT") });
    expect(verdicts).toHaveBeenCalledWith(expect.objectContaining({ orderRef: "#9001", status: "needs_review", reason: "exchange_by_hand" }));
    expect(ntfy).toHaveBeenCalledTimes(1);
    expect(ntfy.mock.calls[0][0].title).toBe("Échange #9001 : à acheter à la main");

    prismaMock.marketplaceReturn.findMany.mockResolvedValue([file({})]);
    expect((await build()).map((j) => j.orderName)).toEqual(["#9001"]);
  });

  it("once the purchase is linked, nothing is said any more", async () => {
    graphql.mockResolvedValue(address("CH"));
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([file({ buyByHand: true })]);
    prismaMock.orderMatch.findFirst.mockResolvedValue({ stockxOrderNumber: "GOAT-1", stockxStatus: "PENDING" });
    expect(await build()).toEqual([]);
    expect(ntfy).not.toHaveBeenCalled();
  });

  it("exchanges unreadable: the pass stops, nothing is bought by mistake", async () => {
    prismaMock.marketplaceReturn.findMany.mockRejectedValue(new Error("db"));
    await expect(build()).rejects.toThrow("db");
  });
});
