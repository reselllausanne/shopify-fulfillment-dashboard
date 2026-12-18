/**
 * Live StockX checkout quote through pckt `/v1/stockx/subtotal` (1 credit, CH / CHF).
 *
 * For every size of a product StockX returns the delivery methods a buyer in `country_code`
 * would see at checkout, each with its all-in `subTotal` (item + fees + shipping + duties).
 * That is exactly what the browser buyer scrapes from the lane cards, so the buyer asks
 * here first and only opens Chrome for a pair that is really buyable, on a lane it already
 * knows. The page total still rules before Place Order; this quote is a gate and a sanity
 * reference, never the price we pay.
 *
 * Lane names: StockX `STANDARD` → STANDARD, `EXPRESS_STANDARD` (Xpress, pre-verified or
 * shipped by a seller) → EXPRESS, `EXPRESS_EXPEDITED` (Xpress, pre-verified, already at
 * StockX: what the web shop sells as Express) → EXPEDITED. Next-day and anything else is
 * ignored.
 */
import { prisma } from "@/app/lib/prisma";
import { pcktClient } from "@/pckt/client";
import { MAX_LOSS_PCT, type StockxDesiredLane, type StockxLaneLabel } from "@/lib/stockxAutoCheckout/types";

export type LiveLane = Exclude<StockxLaneLabel, "UNKNOWN">;
export type LiveLaneTotals = Partial<Record<LiveLane, number>>;

export type LiveVariantQuote = {
  variantId: string;
  /** StockX base size token ("9", "9W", "S"). */
  size: string | null;
  lanes: LiveLaneTotals;
};

export type LiveProductQuote = {
  productId: string;
  title: string | null;
  countryCode: string;
  currencyCode: string;
  fetchedAt: number;
  variants: LiveVariantQuote[];
};

/** Quote handed to the checkout for the final page-vs-live sanity check. */
export type LiveQuoteHint = {
  lanes: LiveLaneTotals;
  at: number;
  source: "pckt_subtotal";
};

export const LIVE_QUOTE_COUNTRY = (process.env.STOCKX_BUY_COUNTRY_CODE ?? "CH").toUpperCase();
export const LIVE_QUOTE_CURRENCY = (process.env.STOCKX_BUY_CURRENCY_CODE ?? "CHF").toUpperCase();
/** pckt caches live StockX reads ≤ 5 min; a batch re-asks the same product within that. */
const QUOTE_CACHE_MS = 4 * 60_000;
/** Page total vs live quote: beyond this the page parse (or the market) is off → re-check. */
export const LIVE_QUOTE_MAX_DRIFT_PCT = 0.08;
export const LIVE_QUOTE_MAX_DRIFT_CHF = 8;
/** Refuse on the quote only when the verdict is clear; a borderline pair still goes to the page. */
export const LIVE_GATE_TOLERANCE_PCT = 0.02;

export function laneFromStockxMethodType(type: string | null | undefined): LiveLane | null {
  const t = String(type ?? "").toUpperCase();
  if (t === "STANDARD") return "STANDARD";
  if (t === "EXPRESS_STANDARD" || t === "EXPRESS_SHIPPED") return "EXPRESS";
  if (t === "EXPRESS_EXPEDITED") return "EXPEDITED";
  return null;
}

type SubtotalJson = {
  data?: {
    product?: {
      title?: string | null;
      variants?: Array<{
        id?: string;
        traits?: { size?: string | null } | null;
        deliveryOptions?: { methods?: Array<{ type?: string; subTotal?: number | string | null }> | null } | null;
      }> | null;
    } | null;
  } | null;
};

/** Pure: pckt subtotal JSON → per-variant lane totals. Variants with no method = no ask. */
export function parseSubtotalResponse(
  json: unknown,
  meta: { productId: string; countryCode: string; currencyCode: string; fetchedAt?: number }
): LiveProductQuote {
  const product = (json as SubtotalJson)?.data?.product ?? null;
  const variants: LiveVariantQuote[] = [];
  for (const v of product?.variants ?? []) {
    if (!v?.id) continue;
    const lanes: LiveLaneTotals = {};
    for (const m of v.deliveryOptions?.methods ?? []) {
      const lane = laneFromStockxMethodType(m?.type);
      const total = Number(m?.subTotal);
      if (!lane || !Number.isFinite(total) || total <= 0) continue;
      const prev = lanes[lane];
      lanes[lane] = prev == null ? Math.round(total * 100) / 100 : Math.min(prev, Math.round(total * 100) / 100);
    }
    variants.push({ variantId: v.id, size: v.traits?.size ?? null, lanes });
  }
  return {
    productId: meta.productId,
    title: product?.title ?? null,
    countryCode: meta.countryCode,
    currencyCode: meta.currencyCode,
    fetchedAt: meta.fetchedAt ?? Date.now(),
    variants,
  };
}

const quoteCache = new Map<string, { at: number; q: LiveProductQuote }>();

/** One pckt call per product (all sizes). Throws on transport / credit errors: callers decide. */
export async function fetchLiveProductQuote(
  productId: string,
  opts: { countryCode?: string; currencyCode?: string; now?: number; force?: boolean } = {}
): Promise<LiveProductQuote> {
  const countryCode = (opts.countryCode ?? LIVE_QUOTE_COUNTRY).toUpperCase();
  const currencyCode = (opts.currencyCode ?? LIVE_QUOTE_CURRENCY).toUpperCase();
  const now = opts.now ?? Date.now();
  const key = `${productId}|${countryCode}|${currencyCode}`;
  const hit = quoteCache.get(key);
  if (!opts.force && hit && now - hit.at < QUOTE_CACHE_MS) return hit.q;
  const json = await pcktClient().get<unknown>("/v1/stockx/subtotal", {
    id: productId,
    country_code: countryCode,
    currency_code: currencyCode,
  });
  const q = parseSubtotalResponse(json, { productId, countryCode, currencyCode, fetchedAt: now });
  quoteCache.set(key, { at: now, q });
  return q;
}

/** Test hook. */
export function clearLiveQuoteCache(): void {
  quoteCache.clear();
}

/** `stx_<variantId>` → StockX product + variant UUID (our KickDB mirror keeps pckt's ids). */
export async function resolveStockxIdsForSupplierVariant(
  supplierVariantId: string
): Promise<{ productId: string; variantId: string } | null> {
  const variantId = supplierVariantId.replace(/^stx_/, "").trim();
  if (!variantId) return null;
  const row = await prisma.kickDBVariant.findUnique({
    where: { kickdbVariantId: variantId },
    select: { product: { select: { kickdbProductId: true } } },
  });
  const productId = row?.product?.kickdbProductId;
  return productId ? { productId, variantId } : null;
}

export type LiveVariantLookup =
  | { ok: true; quote: LiveVariantQuote; product: LiveProductQuote }
  | { ok: false; reason: "no_ids" | "variant_missing" | "fetch_failed"; detail: string };

/** Never throws: a pckt hiccup must not stop a buy, it only loses the gate for that pair. */
export async function liveQuoteForSupplierVariant(
  supplierVariantId: string | null | undefined,
  opts: { now?: number } = {}
): Promise<LiveVariantLookup> {
  if (!supplierVariantId) return { ok: false, reason: "no_ids", detail: "no supplierVariantId" };
  let ids: { productId: string; variantId: string } | null = null;
  try {
    ids = await resolveStockxIdsForSupplierVariant(supplierVariantId);
  } catch (e) {
    return { ok: false, reason: "fetch_failed", detail: `db: ${String((e as Error)?.message || e).slice(0, 120)}` };
  }
  if (!ids) return { ok: false, reason: "no_ids", detail: `no KickDB variant for ${supplierVariantId}` };
  let product: LiveProductQuote;
  try {
    product = await fetchLiveProductQuote(ids.productId, { now: opts.now });
  } catch (e) {
    return { ok: false, reason: "fetch_failed", detail: String((e as Error)?.message || e).slice(0, 160) };
  }
  const quote = product.variants.find((v) => v.variantId === ids!.variantId);
  if (!quote) return { ok: false, reason: "variant_missing", detail: `variant ${ids.variantId} not in live quote` };
  return { ok: true, quote, product };
}

export type LiveGatePolicy =
  /** Shopify: the customer's lane. STANDARD may take a faster lane (the page decides), EXPRESS needs an express-family lane. */
  | { kind: "desired"; desired: StockxDesiredLane; maxAllInChf: number }
  /** Galaxus night buyer: Express when no loss, else any lane within MAX_LOSS_PCT. Cap stays on the page. */
  | { kind: "galaxus_noloss"; maxAllInChf?: number | null };

export type LiveGateVerdict =
  | { status: "buyable"; lane: LiveLane; expectedChf: number; detail: string }
  /** No delivery method at this size: nobody sells it right now. */
  | { status: "oos_no_ask"; detail: string }
  /** Customer paid Express, only Standard sellers: the page path mails ops (unchanged). */
  | { status: "wrong_lane_only"; detail: string }
  | { status: "too_expensive"; cheapestChf: number; detail: string }
  | { status: "cap"; cheapestChf: number; detail: string };

function fmt(n: number): string {
  return n.toFixed(2);
}

/**
 * Pure: decide from the live lanes whether opening the browser can lead to a buy.
 * Refusals are deliberately conservative (tolerance on margin), the page keeps the last word.
 */
export function evaluateLiveQuote(input: {
  lanes: LiveLaneTotals;
  sellChf: number | null;
  policy: LiveGatePolicy;
  maxLossPct?: number;
  tolerancePct?: number;
}): LiveGateVerdict {
  const maxLoss = input.maxLossPct ?? MAX_LOSS_PCT;
  const tol = input.tolerancePct ?? LIVE_GATE_TOLERANCE_PCT;
  const all = (Object.entries(input.lanes) as Array<[LiveLane, number]>).filter(
    ([, v]) => Number.isFinite(v) && v > 0
  );
  const lanesText = all.map(([k, v]) => `${k}:${fmt(v)}`).join(",") || "none";
  if (!all.length) return { status: "oos_no_ask", detail: `live quote: no delivery method (no ask) lanes=[${lanesText}]` };

  let allowed = all;
  if (input.policy.kind === "desired" && input.policy.desired === "EXPRESS") {
    allowed = all.filter(([k]) => k !== "STANDARD");
    if (!allowed.length) {
      return { status: "wrong_lane_only", detail: `live quote: customer Express, only Standard sellers lanes=[${lanesText}]` };
    }
  }
  const [cheapLane, cheapest] = [...allowed].sort((a, b) => a[1] - b[1])[0]!;
  const sell = input.sellChf != null && Number.isFinite(input.sellChf) && input.sellChf > 0 ? input.sellChf : null;

  const cap = input.policy.kind === "desired" ? input.policy.maxAllInChf : input.policy.maxAllInChf ?? null;
  if (cap != null && Number.isFinite(cap) && cap > 0 && cheapest > cap * (1 + tol)) {
    return { status: "cap", cheapestChf: cheapest, detail: `live quote: cheapest ${cheapLane} ${fmt(cheapest)} > cap ${fmt(cap)} lanes=[${lanesText}]` };
  }
  if (sell != null) {
    // Both policies accept a loss up to MAX_LOSS_PCT of the sale; beyond that (plus tolerance) nothing on the page can rescue it.
    const limit = sell * (1 + maxLoss + tol);
    if (cheapest > limit) {
      const m = ((sell - cheapest) / sell) * 100;
      return {
        status: "too_expensive",
        cheapestChf: cheapest,
        detail: `live quote: cheapest ${cheapLane} ${fmt(cheapest)} vs sell ${fmt(sell)} margin ${m.toFixed(1)}% < -${Math.round(maxLoss * 100)}% lanes=[${lanesText}]`,
      };
    }
  }
  // Preferred lane for the detail only: the page applies the real lane policy.
  let lane: LiveLane = cheapLane;
  if (input.policy.kind === "galaxus_noloss") {
    const express = input.lanes.EXPRESS;
    if (express != null && (sell == null || express <= sell)) lane = "EXPRESS";
  } else if (input.policy.desired === "STANDARD" && input.lanes.STANDARD != null) {
    lane = "STANDARD";
  } else if (input.policy.desired === "EXPRESS" && input.lanes.EXPEDITED != null) {
    lane = "EXPEDITED";
  } else if (input.policy.desired === "EXPRESS" && input.lanes.EXPRESS != null) {
    lane = "EXPRESS";
  }
  const expectedChf = input.lanes[lane] ?? cheapest;
  const margin = sell != null ? ` margin ${(((sell - expectedChf) / sell) * 100).toFixed(1)}%` : "";
  return { status: "buyable", lane, expectedChf, detail: `live quote: ${lane} ${fmt(expectedChf)}${margin} lanes=[${lanesText}]` };
}

/** Pure: page total vs the live lane total. `null` = nothing to compare (lane not quoted). */
export function liveQuoteDrift(
  hint: LiveQuoteHint | null | undefined,
  lane: StockxLaneLabel | null | undefined,
  pageTotalChf: number | null | undefined
): { ok: boolean; liveChf: number; deltaChf: number; detail: string } | null {
  if (!hint || !lane || lane === "UNKNOWN" || pageTotalChf == null || !Number.isFinite(pageTotalChf)) return null;
  const live = hint.lanes[lane];
  if (live == null || !(live > 0)) return null;
  const delta = Math.round((pageTotalChf - live) * 100) / 100;
  const limit = Math.max(LIVE_QUOTE_MAX_DRIFT_CHF, live * LIVE_QUOTE_MAX_DRIFT_PCT);
  const ok = Math.abs(delta) <= limit;
  return {
    ok,
    liveChf: live,
    deltaChf: delta,
    detail: `page ${fmt(pageTotalChf)} vs live ${lane} ${fmt(live)} (Δ ${delta >= 0 ? "+" : ""}${fmt(delta)}, limit ±${fmt(limit)}, quoted ${Math.round((Date.now() - hint.at) / 1000)}s ago)`,
  };
}

/** A page total the live quote matches this closely is the real price, whatever the lane card read. */
export const LIVE_VOUCH_MAX_CHF = 1;
export const LIVE_VOUCH_MAX_PCT = 0.01;

/**
 * Pure: the page total moved away from the picked lane card. The gap is no move when the live quote
 * for that lane matches the total (lane card misread, 2026-12-18: card 155.45, total and live 159.75).
 */
export function laneTotalMoved(
  laneChf: number,
  totalChf: number,
  hint: LiveQuoteHint | null | undefined,
  lane: StockxLaneLabel | null | undefined
): boolean {
  if (Math.abs(totalChf - laneChf) <= 0.5) return false;
  const live = hint && lane && lane !== "UNKNOWN" ? hint.lanes[lane] : null;
  if (live == null || !(live > 0)) return true;
  return Math.abs(totalChf - live) > Math.max(LIVE_VOUCH_MAX_CHF, live * LIVE_VOUCH_MAX_PCT);
}

export function toLiveQuoteHint(q: LiveVariantQuote, at: number = Date.now()): LiveQuoteHint {
  return { lanes: { ...q.lanes }, at, source: "pckt_subtotal" };
}
