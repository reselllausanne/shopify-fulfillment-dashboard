import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, cacheFile, orderByName, verdicts } = vi.hoisted(() => ({
  prismaMock: {
    shopifyOrder: { findMany: vi.fn() },
    orderMatch: { findMany: vi.fn(), findFirst: vi.fn() },
    marketplaceReturn: { findMany: vi.fn() },
    savAction: { findMany: vi.fn(async () => []) },
  },
  cacheFile: { value: {} as Record<string, unknown> },
  orderByName: vi.fn(),
  verdicts: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/stockxBuyer/ledger", () => ({ BUYER_DIR: "/tmp/buyer", readJson: async () => cacheFile.value, writeJsonAtomic: async (_p: string, v: any) => void (cacheFile.value = v) }));
vi.mock("@/lib/stockxBuyer/ownedStock", () => ({ loadOwnedStockIndex: async () => null, ownedStockBlocks: () => false }));
vi.mock("@/lib/stockxBuyer/verdictStore", () => ({ recordVerdict: (...a: any[]) => verdicts(...a) }));
vi.mock("@/lib/notify/ntfy", () => ({ notifyNtfy: async () => undefined }));
// Stops each line right after the exchange lock: what follows (slug, size, price) is not under test here.
vi.mock("@/lib/stockxAutoCheckout/nonStockxBuyable", () => ({ isClearlyNotStockxBuyable: () => ({ notBuyable: true, label: "stop" }) }));
vi.mock("@/app/api/shopify/order-by-name/route", () => ({ POST: async (req: Request) => orderByName(await req.json()) }));

import { buildShopifyJobs } from "./shopifyQueue";

const order = (orderName: string, createdAt: string) => ({ orderName, createdAt: new Date(createdAt), netSalesChf: 152.8, financialStatus: "PARTIALLY_REFUNDED", refundedAmountChf: 20, totalSalesChf: 172.8 });
const line = (id: string, sku: string) => ({ lineItemId: id, title: "Nike Zoom Vomero Roam", sku, sizeEU: "39", quantity: 1, price: "172.80", currencyCode: "CHF" });
const exchangeFile = (orderName: string, customerExchange: Record<string, unknown>) => ({ externalOrderId: orderName, rawJson: { customerExchange: { intent: "exchange", lines: [{ replacementVariantId: "v39", replacementSku: "FV2295-002-39" }], ...customerExchange } } });

beforeEach(() => {
  vi.clearAllMocks();
  cacheFile.value = {};
  prismaMock.orderMatch.findMany.mockResolvedValue([]);
  prismaMock.orderMatch.findFirst.mockResolvedValue(null);
});

describe("buildShopifyJobs and size exchanges", () => {
  it("never queues the new size while the pair is not back and checked ok", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([exchangeFile("#8100", { state: "waiting_return" })]);
    prismaMock.shopifyOrder.findMany.mockResolvedValue([order("#8100", "2026-12-15T10:00:00Z")]);
    orderByName.mockReturnValue(new Response(JSON.stringify({ lineItems: [line("gid://shopify/LineItem/1", "FV2295-002-39")] })));
    const logs: string[] = [];
    await buildShopifyJobs({ since: new Date("2026-12-01"), log: (m) => logs.push(m) });
    expect(logs.some((m) => m.includes("exchange_not_released"))).toBe(true);
    expect(verdicts).not.toHaveBeenCalled();
  });

  it("a released exchange on an order older than the window is read again and its new line considered", async () => {
    prismaMock.marketplaceReturn.findMany.mockResolvedValue([exchangeFile("#7969", { state: "released", releasedAt: "2026-12-21T09:00:00Z" })]);
    prismaMock.shopifyOrder.findMany.mockResolvedValue([order("#7969", "2026-11-30T10:00:00Z")]);
    // Lines read before the release: the old size only (non-empty caches never expire on their own).
    cacheFile.value = { "#7969": { at: Date.parse("2026-12-10T00:00:00Z"), lines: [{ ...line("gid://shopify/LineItem/5", "FV2295-002-38.5"), sizeEU: "38.5", skip: false, express: false, gtin: null, productId: null, productHandle: null, saleChf: 172.8 }] } };
    orderByName.mockReturnValue(new Response(JSON.stringify({ lineItems: [line("gid://shopify/LineItem/77", "FV2295-002-39")] })));
    const logs: string[] = [];
    await buildShopifyJobs({ since: new Date("2026-12-01"), log: (m) => logs.push(m) });

    const where = prismaMock.shopifyOrder.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ createdAt: { gte: new Date("2026-12-01") } }, { orderName: { in: ["#7969", "7969"] } }]);
    expect(orderByName).toHaveBeenCalledWith({ orderName: "#7969" });
    expect(logs.some((m) => m.includes("exchange_not_released"))).toBe(false);
    expect(verdicts).toHaveBeenCalledWith(expect.objectContaining({ orderRef: "#7969", lineKey: expect.stringContaining("77") }));
  });
});
