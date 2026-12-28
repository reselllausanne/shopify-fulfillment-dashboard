import { beforeEach, describe, expect, it, vi } from "vitest";

const ext = { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() };
const match = { findUnique: vi.fn(), findUniqueOrThrow: vi.fn(async () => ({ id: "m1" })), update: vi.fn() };
vi.mock("@/app/lib/prisma", () => ({ prisma: { galaxusExternalBuy: ext, galaxusOrderLine: { findUnique: async () => ({ orderId: "o1" }) }, orderMatch: match } }));
vi.mock("@/lib/orderbook/book", () => ({}));
const linkBuy = vi.fn(async (_: Record<string, unknown>) => ({ ok: true }));
vi.mock("@/lib/stockxAutoCheckout/linkAfterBuy", () => ({ linkStockxBuyToShopify: linkBuy }));
vi.mock("@/lib/stockxCheckout", () => ({ loadShopifyLine: async () => ({ shopifyOrderId: "gid://shopify/Order/1", saleChf: 227, createdAt: null, customerEmail: "x@example.com" }) }));
const mail = vi.fn(async () => ({ ok: true }));
vi.mock("@/app/lib/notifications/stockxEmail", () => ({ sendMilestoneEmailForMatch: mail }));
const { linkGoatPurchase, shippedStates } = await import("../link");
const { detectMilestone } = await import("@/app/lib/stockxStatus");

const bought = new Date();
const galaxus = { channel: "GALAXUS_WAREHOUSE", orderRef: "212", orderKey: "o1", lineRef: "l1", unitIndex: 0, productName: "Jordan 1", sku: null, sizeLabel: "44", purchasedAt: bought };
const shop = { ...galaxus, channel: "SHOPIFY", orderRef: "#8165", orderKey: "gid://shopify/Order/1", lineRef: "gid://shopify/LineItem/9" };

beforeEach(() => vi.clearAllMocks());

describe("a GOAT purchase for Galaxus", () => {
  it("is created with its cost and expected date, then gets the parcel number", async () => {
    ext.findUnique.mockResolvedValueOnce(null);
    expect(await linkGoatPurchase(galaxus, { number: "789", word: null, chf: 183.66 })).toBe("créée");
    expect(ext.upsert.mock.calls[0][0].create).toMatchObject({ galaxusOrderId: "o1", galaxusOrderLineId: "l1", unitIndex: 0, supplierKey: "GOAT", supplierOrderNumber: "789", costAmount: 183.66 });
    ext.findUnique.mockResolvedValueOnce({ supplierOrderNumber: "789", cancelledAt: null, costAmount: 183.66 });
    await linkGoatPurchase(galaxus, { number: "GOAT-789", word: "SHIPPED", tracking: "1883895716", chf: 190 });
    expect(ext.update.mock.calls[0][0].data).toMatchObject({ status: "SHIPPED", trackingNumber: "1883895716", costAmount: 183.66 });
  });

  it("frees the line when GOAT cancels, and never touches another purchase", async () => {
    ext.findUnique.mockResolvedValueOnce({ supplierOrderNumber: "789", cancelledAt: null });
    expect(await linkGoatPurchase(galaxus, { number: "789", word: "CANCELLED" })).toBe("annulée");
    expect(ext.update.mock.calls[0][0].data.cancelledAt).toBeInstanceOf(Date);
    ext.findUnique.mockResolvedValue({ supplierOrderNumber: "555", cancelledAt: null });
    await linkGoatPurchase(galaxus, { number: "789", word: "SHIPPED" });
    await linkGoatPurchase(galaxus, { number: "789", word: "CANCELLED" });
    expect(ext.update).toHaveBeenCalledTimes(1);
    expect(ext.upsert).not.toHaveBeenCalled();
  });
});

describe("a GOAT purchase for the shop", () => {
  it("is linked like a StockX one; the customer hears of an old purchase only when it moves", async () => {
    match.findUnique.mockResolvedValueOnce(null);
    await linkGoatPurchase(shop, { number: "789", word: null, chf: 146 });
    expect(linkBuy.mock.calls[0][0]).toMatchObject({ stockxOrderNumber: "GOAT-789", supplierCost: 146, shopifyTotalPrice: 227, skipPostLinkEmail: false });
    match.findUnique.mockResolvedValueOnce(null);
    await linkGoatPurchase({ ...shop, purchasedAt: new Date(Date.now() - 11 * 86_400_000) }, { number: "789", word: null });
    expect(linkBuy.mock.calls[1][0]).toMatchObject({ skipPostLinkEmail: true });
    expect(mail).not.toHaveBeenCalled();
  });

  it("shipped: parcel number and one mail; a live StockX purchase is left alone", async () => {
    match.findUnique.mockResolvedValueOnce({ id: "m1", stockxOrderNumber: "GOAT-789", stockxStatus: "ORDERED", stockxAwb: null });
    await linkGoatPurchase(shop, { number: "789", word: "SHIPPED", tracking: "188" });
    expect(match.update.mock.calls[0][0].data).toMatchObject({ stockxStatus: "SHIPPED", stockxAwb: "188" });
    expect(mail).toHaveBeenCalledTimes(1);
    match.findUnique.mockResolvedValueOnce({ id: "m1", stockxOrderNumber: "03-ABCDEFGH", stockxStatus: "AC_SHIPPED", stockxAwb: "1" });
    expect(await linkGoatPurchase(shop, { number: "789", word: "SHIPPED" })).toBe("un autre achat est noté sur la ligne");
    expect(match.update).toHaveBeenCalledTimes(1);
  });

  it("the steps written say « on its way to Switzerland »", () => {
    expect(detectMilestone("STANDARD", shippedStates(), "GOAT-789")?.key).toBe("DELIVERED_TO_SWISS_DISTRIBUTOR");
  });
});
