/**
 * Sends the exact shop price of our products to a country feed of Google
 * Merchant Center.
 *
 * Simprosys sends the price of the extra countries once and hardly refreshes
 * it: on 2026-12-28, 63 of 200 French prices were exact at Google, against 199
 * of 200 in Switzerland. Our own source is placed before Simprosys for the
 * price; it holds nothing else.
 *
 * Every run compares what Google has now with what the shop charges now, and
 * sends the differences only.
 */
import { resolveAdsConfig } from "@/adsanalytics/config";
import { searchRows } from "@/adsanalytics/google/adsClient";
import { insertSupplementalProductAttributes } from "@/adsanalytics/explorer/merchantClient";
import { MERCHANT_ID } from "@/adsanalytics/merchant/feedColorJob";
import { sendAll, type SendOptions, type SendResult } from "@/adsanalytics/merchant/sendAll";
import { startBulkQuery, streamJsonl, waitBulkQuery } from "@/shopify/bulk/variantSnapshot";

/** "Resell Lausanne Prices" in Merchant Center. */
export const PRICE_SOURCE = `accounts/${MERCHANT_ID}/dataSources/10808476650`;

export type PriceFeed = { feedLabel: string; language: string; country: string; currency: string };

/** Feeds whose default rule reads our price source first. */
export const PRICE_FEEDS: readonly PriceFeed[] = [
  { feedLabel: "EUR-FR-FR", language: "fr", country: "FR", currency: "EUR" },
];

export type PriceWrite = { offerId: string; amountMicros: string };

/** "shopify_CH_<product>_<variant>" -> variant id. */
export function variantIdOfOffer(offerId: string): string | null {
  return /^shopify_[a-z]+_\d+_(\d+)$/i.exec(offerId)?.[1] ?? null;
}

/** "205.95" -> 205950000, without the rounding errors of a decimal product. */
export function toMicros(amount: string | number): number {
  return Math.round(Number(amount) * 100) * 10_000;
}

/** Pure: the offers whose price at Google is not the shop's. Unknown or zero prices are never sent. */
export function planPriceWrites(
  google: ReadonlyMap<string, number>,
  shop: ReadonlyMap<string, number>
): { writes: PriceWrite[]; exact: number; notRead: number } {
  const writes: PriceWrite[] = [];
  let exact = 0;
  let notRead = 0;
  for (const [offerId, atGoogle] of google) {
    const variantId = variantIdOfOffer(offerId);
    const atShop = variantId ? shop.get(variantId) : undefined;
    if (!atShop || !(atShop > 0)) notRead += 1;
    else if (atShop === atGoogle) exact += 1;
    else writes.push({ offerId, amountMicros: String(atShop) });
  }
  return { writes, exact, notRead };
}

/** Price Google shows now, by offer id, in micros (about 75 s for 860k offers). */
export async function readGooglePrices(feed: PriceFeed, category: string): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  const query = `SELECT shopping_product.item_id, shopping_product.price_micros, shopping_product.currency_code FROM shopping_product
    WHERE shopping_product.feed_label = '${feed.feedLabel}' AND shopping_product.custom_attribute0 = '${category}'`;
  for await (const row of searchRows(resolveAdsConfig(), query, { timeoutMs: 180_000 })) {
    const product = (row as { shoppingProduct?: Record<string, unknown> }).shoppingProduct;
    if (!product?.itemId || product.currencyCode !== feed.currency) continue;
    prices.set(String(product.itemId), Number(product.priceMicros));
  }
  return prices;
}

/** Price the shop charges in one country, by variant id, in micros. `since`: only sizes changed after it. */
export async function readShopPrices(feed: PriceFeed, since: Date | null): Promise<Map<string, number>> {
  const filter = since ? `(query: "updated_at:>='${since.toISOString()}'")` : "";
  const id = await startBulkQuery(
    `{ productVariants${filter} { edges { node { id contextualPricing(context: {country: ${feed.country}}) { price { amount currencyCode } } } } } }`,
    30 * 60_000
  );
  const url = await waitBulkQuery(id, 3 * 60 * 60_000);
  const prices = new Map<string, number>();
  if (!url) return prices;
  await streamJsonl(url, (line: { id?: string; contextualPricing?: { price?: { amount: string; currencyCode: string } } }) => {
    const price = line.contextualPricing?.price;
    // Never send a price in another currency: it means the market settings changed.
    if (!line.id || !price || price.currencyCode !== feed.currency) return;
    prices.set(line.id.split("/").pop() as string, toMicros(price.amount));
  });
  return prices;
}

export function sendPrices(
  writes: readonly PriceWrite[],
  feed: PriceFeed,
  options: SendOptions & { send?: typeof insertSupplementalProductAttributes }
): Promise<SendResult> {
  const send = options.send ?? insertSupplementalProductAttributes;
  return sendAll(
    writes,
    (write) => write.offerId,
    (write) =>
      send(
        MERCHANT_ID,
        PRICE_SOURCE,
        { offerId: write.offerId, contentLanguage: feed.language, feedLabel: feed.feedLabel },
        { price: { amountMicros: write.amountMicros, currencyCode: feed.currency } }
      ),
    options
  );
}
