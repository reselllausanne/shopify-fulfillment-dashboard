import { prisma } from "@/app/lib/prisma";
import { buyerExchangeView, type BuyerExchangeView } from "./exchangeState";

/** Exchanges older than this are not looked at by the buyer any more (released long ago, or forgotten). */
export const EXCHANGE_BUYER_WINDOW_DAYS = 60;

/**
 * The size exchanges as the StockX buyer needs them (lib/stockxBuyer/shopifyQueue.ts): the orders whose new size was
 * handed over (bought even when older than the buyer's window), and the replacement lines it must not buy yet.
 */
export async function loadBuyerExchangeView(now = new Date()): Promise<BuyerExchangeView> {
  const rows = await prisma.marketplaceReturn.findMany({
    where: {
      platform: "shopify",
      createdAt: { gte: new Date(now.getTime() - EXCHANGE_BUYER_WINDOW_DAYS * 86_400_000) },
      rawJson: { path: ["customerExchange", "intent"], equals: "exchange" },
    },
    select: { externalOrderId: true, rawJson: true },
    take: 1000,
  });
  return buyerExchangeView(rows);
}
