/**
 * Price-gap signals for one offer. Pure: no IO, no clock (callers pass `now`).
 */
import { deriveStockxRawAskFromStoredBuyPrice } from "@/galaxus/pricing/suggestedSellPrice";
import { stxSourceCostChfFromRaw } from "@/shopify/pricing/calcShopifySellPrice";

export type StockxSignals = {
  /** StockX lowest ask (CHF list price, before StockX fees), derived from the stored buy. */
  askChf: number | null;
  /** What we pay StockX at checkout in CH: ask x 1.1065 + 20. */
  allInChf: number | null;
};

function positive(value: number | null | undefined): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * `SupplierVariant.standardBuyPrice` (fallback `price`) stores the estimated StockX buy
 * (ask x 1.1065 + shipping). Reverse it to the ask, then rebuild the all-in cost with the
 * pricing module's own formula so this never drifts from the storefront price logic.
 */
export function stockxSignalsFromStoredBuy(
  storedBuyChf: number | null | undefined,
  product: { urlKey?: string | null; name?: string | null } | null = null
): StockxSignals {
  const buy = positive(storedBuyChf);
  if (buy == null) return { askChf: null, allInChf: null };
  const ask = deriveStockxRawAskFromStoredBuyPrice(buy, {
    slug: product?.urlKey ?? null,
    urlKey: product?.urlKey ?? null,
    name: product?.name ?? null,
  });
  if (ask == null) return { askChf: null, allInChf: null };
  return { askChf: ask, allInChf: round2(stxSourceCostChfFromRaw(ask)) };
}

/** US list price (USD) -> Swiss-shelf CHF proxy. */
export function retailChfFromUsd(retailUsd: number | null | undefined, usdToChf: number): number | null {
  const usd = positive(retailUsd);
  if (usd == null || !(usdToChf > 0)) return null;
  return round2(usd * usdToChf);
}

/** a / b, or null when either side is missing. */
export function ratio(a: number | null | undefined, b: number | null | undefined): number | null {
  const x = positive(a);
  const y = positive(b);
  if (x == null || y == null) return null;
  return Math.round((x / y) * 10_000) / 10_000;
}

/** Hours between a timestamp and `now`; null when unknown. */
export function ageHours(at: Date | string | null | undefined, now: Date): number | null {
  if (at == null) return null;
  const t = at instanceof Date ? at.getTime() : Date.parse(at);
  if (!Number.isFinite(t)) return null;
  return Math.round(((now.getTime() - t) / 3_600_000) * 10) / 10;
}

/**
 * Retail price in USD from KickDB. The `retailPrice` column is what the study used. The
 * trait list is read as a fallback because `pickTraitValue` matches substrings: pckt
 * catalog traits list "Estimated Retail Price" (often "0") before "Retail Price", and the
 * column then stores 0. Only an exact "Retail Price" trait counts here.
 */
export function retailUsdFromKickdb(
  column: number | null | undefined,
  traits: unknown
): { usd: number | null; source: "column" | "trait" | null } {
  const fromColumn = positive(column);
  if (fromColumn != null) return { usd: fromColumn, source: "column" };
  const list = Array.isArray(traits) ? traits : [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const name = String(row.trait ?? row.name ?? row.key ?? "").trim().toLowerCase();
    if (name !== "retail price") continue;
    const usd = positive(Number(String(row.value ?? "").replace(/[^0-9.]/g, "")));
    if (usd != null) return { usd, source: "trait" };
  }
  return { usd: null, source: null };
}

/** Offer id "shopify_CH_<product>_<variant>" (case-insensitive) -> ids, or null. */
export function parseShopifyOfferId(offerId: string): { productId: string; variantId: string } | null {
  const m = /^shopify_ch_(\d+)_(\d+)$/i.exec(String(offerId ?? "").trim());
  return m ? { productId: m[1], variantId: m[2] } : null;
}

export function microsToChf(micros: string | number | null | undefined): number | null {
  const n = Number(micros);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round2(n / 1e6);
}
