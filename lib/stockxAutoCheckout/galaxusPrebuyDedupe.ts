/**
 * Galaxus pre-buy dedupe: before the night buyer opens a StockX checkout, look for a StockX
 * purchase of the same product + size that is linked to NOTHING (no Galaxus / Decathlon /
 * Shopify match), on both StockX accounts.
 *
 * Why: the Galaxus path only checked `GalaxusStockxMatch` for its own unit. A manual buy, a
 * buy whose link failed, or a buy made for another channel and never linked was invisible,
 * so the night buyer could buy the same pair a second time. Shopify has had this check since
 * the start (runPrebuyDedupeCheck); this brings Galaxus to the same level.
 *
 * Verdict:
 * - 0 unlinked hits → buy as usual.
 * - ≥1 unlinked hit → `needs_review` / `prebuy_dedupe`. Never auto-linked: the hit may belong
 *   to a Shopify order whose link is still pending. A human links it (or releases the line).
 * - StockX list unreadable → no buy this pass (fail closed), counted as an infra failure.
 *
 * Kill switch: GALAXUS_PREBUY_DEDUPE=0.
 */
import type { GalaxusBuyCandidate } from "@/lib/stockxAutoCheckout/galaxusBuyCandidates";
import {
  findUnlinkedStockxMatches,
  type PrebuyDedupeInput,
  type PrebuyStxHit,
} from "@/lib/stockxAutoCheckout/prebuyDedupe";

export const GALAXUS_PREBUY_REASON = "prebuy_dedupe";
export const GALAXUS_PREBUY_UNAVAILABLE_REASON = "prebuy_unavailable";

export function galaxusPrebuyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(0|false|off|no)$/i.test(String(env.GALAXUS_PREBUY_DEDUPE ?? "").trim());
}

/** Pure: map a Galaxus candidate to the shared prebuy matcher input (window starts at order date - 24 h). */
export function galaxusPrebuyInput(
  c: Pick<GalaxusBuyCandidate, "galaxusOrderId" | "orderDate" | "productName" | "styleId" | "sizeEU" | "slug" | "gtin">,
  unitIndex: number,
  now: Date = new Date()
): PrebuyDedupeInput {
  const orderDate = c.orderDate && Number.isFinite(c.orderDate.getTime()) ? c.orderDate : now;
  return {
    shopifyOrderName: `galaxus:${c.galaxusOrderId}:u${unitIndex}`,
    shopifyOrderId: "",
    shopifyLineItemId: "",
    shopifyCreatedAt: orderDate.toISOString(),
    title: c.productName,
    sku: c.styleId ?? null,
    sizeEU: c.sizeEU || null,
    urlKeyHint: c.slug || null,
    gtin: c.gtin ?? null,
  };
}

export type GalaxusPrebuyVerdict =
  | { kind: "clear" }
  | { kind: "block"; hits: PrebuyStxHit[]; detail: string }
  | { kind: "unavailable"; detail: string };

/** Pure: hits → verdict + short ops detail. */
export function galaxusPrebuyVerdict(hits: PrebuyStxHit[]): GalaxusPrebuyVerdict {
  if (!hits.length) return { kind: "clear" };
  const parts = hits
    .slice(0, 5)
    .map((h) => `${h.orderNumber} (${h.account}${h.sizeEU ? ` EU ${h.sizeEU}` : ""}${h.purchaseDate ? ` ${h.purchaseDate.slice(0, 10)}` : ""})`);
  const more = hits.length > 5 ? ` +${hits.length - 5}` : "";
  return { kind: "block", hits, detail: `unlinked StockX buy: ${parts.join(", ")}${more}` };
}

export async function runGalaxusPrebuyCheck(
  candidate: GalaxusBuyCandidate,
  unitIndex: number,
  deps: { find?: typeof findUnlinkedStockxMatches } = {}
): Promise<GalaxusPrebuyVerdict> {
  const find = deps.find ?? findUnlinkedStockxMatches;
  try {
    const hits = await find(galaxusPrebuyInput(candidate, unitIndex));
    return galaxusPrebuyVerdict(hits);
  } catch (e: any) {
    return { kind: "unavailable", detail: String(e?.message || e).slice(0, 200) };
  }
}
