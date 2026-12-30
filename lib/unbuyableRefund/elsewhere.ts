import { MAX_LOSS_PCT } from "@/lib/stockxAutoCheckout/types";
import { deliversChOrFr, type BuyableOffer } from "@/lib/orderbook/buyElsewhere";

/**
 * Before a pair StockX cannot supply is refunded, the shops of the world are searched for it (Google Shopping in
 * 8 countries, each shop page read). An offer that is sure (same barcode, or our size seen in stock), delivers to
 * Switzerland or France and costs at most the sale + 10 % (shipping included when the shop gives it) stops the
 * refund: a person buys it and links the purchase. Nothing is bought here.
 */

/** A search of the same pair is reused for this long (SerpAPI: ~17 searches each). */
export const ELSEWHERE_TTL_MS = 48 * 3_600_000;
/** Paid searches per pass; the others wait for the next pass. */
export const ELSEWHERE_PAID_PER_PASS = 3;

export type FoundElsewhere = { seller: string; priceChf: number; shipChf: number | null; url: string; where: "CH" | "FR" };

/** Pure: the offer that stops the refund, cheapest first; null when none is good enough. */
export function bestElsewhere(offers: BuyableOffer[], saleChf: number | null): FoundElsewhere | null {
  if (!(saleChf && saleChf > 0)) return null;
  const cap = saleChf * (1 + MAX_LOSS_PCT);
  const good = offers
    .filter((o) => !o.isSelf && o.verdict !== "UNVERIFIED" && deliversChOrFr(o.delivery) && o.priceChf != null)
    .map((o) => ({ o, total: (o.priceChf ?? 0) + (o.shipChf ?? 0) }))
    .filter((x) => x.total <= cap)
    .sort((a, b) => a.total - b.total);
  const best = good[0];
  if (!best) return null;
  return { seller: best.o.seller, priceChf: best.o.priceChf!, shipChf: best.o.shipChf ?? null, url: best.o.checkoutUrl ?? best.o.url, where: best.o.delivery?.CH ? "CH" : "FR" };
}

export type ElsewhereInput = { gtin: string | null; name: string; size: string | null; sku?: string | null };

/** The stored search of the last 48 h, else a new paid one (recorded); null when no paid search is left. */
export async function searchElsewhere(input: ElsewhereInput, allowPaid: boolean, opts: { observedBy?: string } = {}): Promise<{ offers: BuyableOffer[]; paid: boolean } | null> {
  const [{ prisma }, store, be] = await Promise.all([import("@/app/lib/prisma"), import("@/lib/orderbook/buyElsewhereStore"), import("@/lib/orderbook/buyElsewhere")]);
  const key = store.whereToBuyKey(input);
  const stored = await store.readFreshSearch(prisma, { key, gtin: input.gtin, ttlMs: ELSEWHERE_TTL_MS }).catch(() => null);
  // The store keeps every shop read, look-alikes included: the same proof is asked of them as of a new search
  // (2026-12-30: the phone offered the JR5743 of Select Store for a JR4743, and another Spizike for ours).
  if (stored) return { offers: be.exactOffers(stored.offers, { gtin: input.gtin, name: input.name }), paid: false };
  if (!allowPaid) return null;
  const { randomUUID } = await import("node:crypto");
  const { skuWithReference } = await import("@/lib/orderbook/articleReference");
  const sku = await skuWithReference(prisma, input);
  const r = await be.findBuyableOffers({ gtin: input.gtin, name: input.name, sizeLabel: input.size, sku }, { countries: be.countriesFromEnv(), budgetMs: 90_000, pageTimeoutMs: 12_000 });
  const at = new Date();
  await store
    .recordSearch(prisma, { key, run: randomUUID(), at, input: { gtin: input.gtin, sku, name: input.name, size: input.size }, result: r, observedBy: opts.observedBy ?? "unbuyable-refund" })
    .catch(() => null);
  return { offers: be.exactOffers(r.offers, { gtin: input.gtin, name: input.name }), paid: true };
}
