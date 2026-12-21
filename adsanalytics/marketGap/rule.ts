/**
 * PUSH / NORMAL / HOLD for one offer. Pure; every threshold comes from
 * `MARKET_GAP_CONFIG.rule` (study of 2026-12-10).
 *
 *   PUSH   in store, or a lifestyle sneaker priced 150-300 CHF whose StockX ask is not
 *          above 1.10 x retail (retail = KickDB US list price x 1.10).
 *   HOLD   no StockX/KickDB link, or priced under 150 CHF. Never for in-store offers or
 *          proven winners (product with >= 3 conversions and ROAS >= 5 over the window).
 *   NORMAL everything else.
 */
import type { MarketGapRuleConfig } from "@/adsanalytics/marketGap/config";
import { retailChfFromUsd } from "@/adsanalytics/marketGap/gapMath";

export const BUCKETS = ["PUSH", "NORMAL", "HOLD"] as const;
export type Bucket = (typeof BUCKETS)[number];

export type ProductHistory = {
  conversions: number;
  costChf: number;
  valueChf: number;
};

export type RuleInput = {
  inStore: boolean;
  /** Our current advertised price, CHF. */
  priceChf: number | null;
  /** StockX lowest ask, CHF (null = no StockX link). */
  askChf: number | null;
  /** KickDB retail, USD (null = no KickDB product or no retail). */
  retailUsd: number | null;
  kind: string;
  /** The Shopify product's (all sizes) history over the window. */
  product: ProductHistory | null;
};

export type RuleDecision = {
  bucket: Bucket;
  /** Machine-readable reasons, in evaluation order. */
  reasons: string[];
};

export function isProvenWinner(history: ProductHistory | null, rule: MarketGapRuleConfig): boolean {
  if (!history) return false;
  if (!(history.conversions >= rule.provenMinConversions)) return false;
  if (!(history.costChf > 0)) return history.valueChf > 0;
  return history.valueChf / history.costChf >= rule.provenMinRoas;
}

/** Reasons the offer has no usable StockX/KickDB link (empty = linked). */
export function missingLinkReasons(input: Pick<RuleInput, "priceChf" | "askChf" | "retailUsd">): string[] {
  const out: string[] = [];
  if (!(Number(input.priceChf) > 0)) out.push("no_price");
  if (!(Number(input.askChf) > 0)) out.push("no_stockx_ask");
  if (!(Number(input.retailUsd) > 0)) out.push("no_kickdb_retail");
  return out;
}

export function decideBucket(input: RuleInput, rule: MarketGapRuleConfig): RuleDecision {
  if (rule.pushInStore && input.inStore) return { bucket: "PUSH", reasons: ["in_store"] };

  const reasons: string[] = [];
  const holdReasons: string[] = [];
  if (rule.holdWithoutStockxLink) holdReasons.push(...missingLinkReasons(input));
  const price = Number(input.priceChf);
  if (price > 0 && price < rule.holdBelowPriceChf) holdReasons.push(`price_lt_${rule.holdBelowPriceChf}`);

  if (holdReasons.length > 0) {
    if (!isProvenWinner(input.product, rule)) return { bucket: "HOLD", reasons: holdReasons };
    reasons.push("proven_winner_not_held", ...holdReasons);
  }

  const retailChf = retailChfFromUsd(input.retailUsd, rule.retailUsdToChf);
  const ask = Number(input.askChf);
  const kindOk = rule.pushKinds.includes(input.kind);
  const bandOk = price >= rule.pushMinPriceChf && price <= rule.pushMaxPriceChf;
  const notHype = retailChf != null && ask > 0 && ask <= rule.pushMaxAskToRetail * retailChf;
  if (kindOk && bandOk && notHype) {
    return { bucket: "PUSH", reasons: [...reasons, "lifestyle_in_band_not_hype"] };
  }

  if (!kindOk) reasons.push("kind_not_pushed");
  else if (!bandOk) reasons.push("price_out_of_push_band");
  else if (retailChf == null || !(ask > 0)) reasons.push("no_hype_check");
  else reasons.push("hype_ask_above_retail");
  return { bucket: "NORMAL", reasons };
}
