/**
 * Sends the missing `color` of our products to Google Merchant Center.
 *
 * Simprosys builds the feeds and does not read our colour, so Google limits
 * the products in countries where colour is required (France: "Missing color").
 * We add it through our own supplemental source, which only fills gaps: the
 * primary feed keeps priority (see the default rule of each primary source).
 *
 * The work list comes from Google itself (products it reports without colour),
 * so a run repairs whatever is missing: new products, expired values, failures.
 */
import { prisma } from "@/app/lib/prisma";
import { resolveAdsConfig } from "@/adsanalytics/config";
import { searchRows } from "@/adsanalytics/google/adsClient";
import { insertSupplementalProductAttributes } from "@/adsanalytics/explorer/merchantClient";
import { feedColor, type FeedColorLanguage } from "@/adsanalytics/merchant/feedColor";

export const MERCHANT_ID = "669442699";
export const COLOR_SOURCE = `accounts/${MERCHANT_ID}/dataSources/10809487486`;

/** Feeds linked to COLOR_SOURCE by their default rule. */
export const COLOR_FEEDS: Record<string, FeedColorLanguage> = { "EUR-FR-FR": "fr" };

export type MissingOffer = { offerId: string; title: string };
export type ColorWrite = { offerId: string; color: string };

/** "shopify_CH_<product>_<variant>" -> product id. */
export function productIdOfOffer(offerId: string): string | null {
  return /^shopify_[a-z]+_(\d+)_\d+$/i.exec(offerId)?.[1] ?? null;
}

/** Pure: which colour to send for each offer, and how many have none. */
export function planColorWrites(
  offers: readonly MissingOffer[],
  colorways: ReadonlyMap<string, string>,
  language: FeedColorLanguage,
  done: ReadonlySet<string> = new Set()
): { writes: ColorWrite[]; withoutColor: number; alreadySent: number } {
  const writes: ColorWrite[] = [];
  let withoutColor = 0;
  let alreadySent = 0;
  for (const offer of offers) {
    if (done.has(offer.offerId)) {
      alreadySent += 1;
      continue;
    }
    const productId = productIdOfOffer(offer.offerId);
    const color = productId ? feedColor(colorways.get(productId), language, offer.title) : null;
    if (color) writes.push({ offerId: offer.offerId, color });
    else withoutColor += 1;
  }
  return { writes, withoutColor, alreadySent };
}

/** Offers of one feed and category that Google reports without colour (about 75 s for 860k). */
export async function readOffersWithoutColor(feedLabel: string, category: string): Promise<MissingOffer[]> {
  const offers: MissingOffer[] = [];
  const query = `SELECT shopping_product.item_id, shopping_product.title, shopping_product.issues FROM shopping_product
    WHERE shopping_product.feed_label = '${feedLabel}' AND shopping_product.custom_attribute0 = '${category}'`;
  for await (const row of searchRows(resolveAdsConfig(), query, { timeoutMs: 180_000 })) {
    const product = (row as { shoppingProduct?: Record<string, unknown> }).shoppingProduct;
    const issues = (product?.issues ?? []) as Array<{ attributeName?: string }>;
    if (!product?.itemId || !issues.some((issue) => issue.attributeName === "color")) continue;
    offers.push({ offerId: String(product.itemId), title: String(product.title ?? "") });
  }
  return offers;
}

/** StockX colourway of every product on the site, by Shopify product id. */
export async function readColorways(): Promise<Map<string, string>> {
  const rows = await prisma.$queryRaw<Array<{ sid: string; colorway: string }>>`
    SELECT s."shopifyProductId" AS sid, p."colorway" AS colorway
    FROM "ShopifySyncState" s
    JOIN "KickDBProduct" p ON p."kickdbProductId" = s."kickdbProductId"
    WHERE s."shopifyProductId" IS NOT NULL AND p."colorway" <> ''`;
  return new Map(rows.map((row) => [row.sid.split("/").pop() as string, row.colorway]));
}

/** Sends the colours in parallel, never faster than `perSecond` (Google allows 1,000 per second). */
export async function sendColors(
  writes: readonly ColorWrite[],
  feedLabel: string,
  language: FeedColorLanguage,
  options: {
    perSecond: number;
    concurrency: number;
    onSent?: (offerId: string) => void;
    onProgress?: (sent: number, failed: number) => void;
    send?: typeof insertSupplementalProductAttributes;
  }
): Promise<{ sent: number; failed: number; errors: string[] }> {
  const send = options.send ?? insertSupplementalProductAttributes;
  const startedAt = Date.now();
  const errors: string[] = [];
  let next = 0;
  let sent = 0;
  let failed = 0;
  // A wrong setting refuses everything: stop early instead of sending 800,000 refusals.
  const tooManyFailures = () => failed >= 200 && failed > sent * 0.05;

  const worker = async () => {
    while (next < writes.length && !tooManyFailures()) {
      const index = next;
      next += 1;
      const wait = startedAt + (index / options.perSecond) * 1000 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const { offerId, color } = writes[index];
      try {
        await send(MERCHANT_ID, COLOR_SOURCE, { offerId, contentLanguage: language, feedLabel }, { color });
        sent += 1;
        options.onSent?.(offerId);
      } catch (err) {
        failed += 1;
        if (errors.length < 10) errors.push(`${offerId}: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`);
      }
      if ((sent + failed) % 10_000 === 0) options.onProgress?.(sent, failed);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, writes.length) }, worker));
  if (tooManyFailures()) errors.unshift(`stopped after ${failed} refusals`);
  return { sent, failed, errors };
}
