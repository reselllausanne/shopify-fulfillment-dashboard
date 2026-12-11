/**
 * express_standard / express_expedited / express_shipped — real express lanes
 * (published on marketplaces). KickDB switched many products to `express_shipped`;
 * keep mapping this to express_standard so downstream feed rules still treat it as express.
 * standard — non-express fallback (forceImport only). Marketplace feeds must NOT
 * publish this as a dropship row; physical (liquidation) stock still routes through
 * the mirror resolver.
 */
export type StxDeliveryType = "express_standard" | "express_expedited" | "standard";

export type SelectedStxOffer = {
  deliveryType: StxDeliveryType;
  price: number;
  asks: number;
};

function lanesFromEnv(raw: string | undefined, fallback: readonly string[]): Set<string> {
  const list = String(raw ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list.length > 0 ? list : fallback);
}

const SHOPIFY_EXPRESS_LANES_DEFAULT = ["express_expedited"] as const;
const GALAXUS_EXPRESS_LANES_DEFAULT = ["express_shipped", "express_standard", "express_expedited"] as const;

/**
 * Raw StockX lane types sold as express **on Shopify** (`expressBuyPrice`, `express_price`
 * metafield, Python creator). Default: `express_expedited` only, which StockX describes as
 * "Xpress ships and is pre-verified by StockX": the pair is already at StockX.
 * `express_shipped` (checkout name `EXPRESS_STANDARD`) is "pre-verified by StockX or ships
 * directly from a StockX Verified Seller", so it can take as long as standard and is never
 * promised as express to a web customer (decision 2026-12-11, replaces 2026-12-06).
 * Env override: STX_EXPRESS_LANES="express_expedited,express_shipped".
 */
export function stxExpressLanes(): Set<string> {
  return lanesFromEnv(process.env.STX_EXPRESS_LANES, SHOPIFY_EXPRESS_LANES_DEFAULT);
}

/**
 * Raw StockX lane types that count as an express (direct-delivery) offer **on Galaxus**:
 * every express lane, `express_expedited` included (decision 2026-12-07: Galaxus wants as
 * many DD offers as possible, the marketplace promise is in days not "same day"). Drives
 * the active lane (`price` / `stock` / `deliveryType`) of the SupplierVariant row.
 * Env override: STX_GALAXUS_EXPRESS_LANES.
 */
export function stxGalaxusExpressLanes(): Set<string> {
  return lanesFromEnv(process.env.STX_GALAXUS_EXPRESS_LANES, GALAXUS_EXPRESS_LANES_DEFAULT);
}

/**
 * A lane the buyer can actually purchase from (standard or any express lane we know).
 * `express_nextday` and unknown types are never counted as stock anywhere.
 */
export function isStxBuyableLaneType(type: unknown): boolean {
  const t = String(type ?? "").trim().toLowerCase();
  return t === "standard" || t === "express_shipped" || t === "express_standard" || t === "express_expedited";
}

/** Minimum asks on the lane before it counts as an express offer (STX_EXPRESS_MIN_ASKS, default 1). */
export function stxExpressMinAsks(): number {
  const n = Number(process.env.STX_EXPRESS_MIN_ASKS ?? 1);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

// Tie-break at equal price, only reachable with several lanes (Galaxus active lane).
const EXPRESS_DELIVERY_RANK: Record<StxDeliveryType, number> = {
  express_standard: 0,
  express_expedited: 1,
  standard: 99,
};

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeDeliveryType(value: unknown): StxDeliveryType | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "express_shipped") return "express_standard";
  if (normalized === "express_standard") return "express_standard";
  if (normalized === "express_expedited") return "express_expedited";
  return null;
}

export function selectStxStandardOffer(prices: unknown): SelectedStxOffer | null {
  const list = Array.isArray(prices) ? prices : [];
  const candidates: Array<SelectedStxOffer & { idx: number }> = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const row = list[idx] as Record<string, unknown>;
    if (String(row?.type ?? "").trim().toLowerCase() !== "standard") continue;

    const price = toNumber(row?.price);
    const asks = toInt(row?.asks);
    if (!price || price <= 0) continue;
    // A lane with no ask cannot be bought: it is not an offer.
    if (asks === null || asks < 1) continue;

    candidates.push({ deliveryType: "standard", price, asks, idx });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    return a.idx - b.idx;
  });

  const winner = candidates[0];
  return {
    deliveryType: winner.deliveryType,
    price: winner.price,
    asks: winner.asks,
  };
}

/**
 * Cheapest express offer among `expressLanes` (default: the Shopify set, `stxExpressLanes()`).
 * Pass `stxGalaxusExpressLanes()` for the marketplace lane.
 */
export function selectStxActiveOffer(
  prices: unknown,
  options?: { expressLanes?: Set<string> }
): SelectedStxOffer | null {
  const list = Array.isArray(prices) ? prices : [];
  const candidates: Array<SelectedStxOffer & { idx: number }> = [];

  const lanes = options?.expressLanes ?? stxExpressLanes();
  const minAsks = stxExpressMinAsks();
  for (let idx = 0; idx < list.length; idx += 1) {
    const row = list[idx] as any;
    const rawType = String(row?.type ?? "").trim().toLowerCase();
    if (!lanes.has(rawType)) continue;
    const deliveryType = normalizeDeliveryType(rawType);
    if (!deliveryType) continue;

    const price = toNumber(row?.price);
    const asks = toInt(row?.asks);
    if (!price || price <= 0) continue;
    // A lane with too few asks cannot be bought reliably: it is not an offer.
    if (asks === null || asks < minAsks) continue;

    candidates.push({ deliveryType, price, asks, idx });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    const rankDiff = EXPRESS_DELIVERY_RANK[a.deliveryType] - EXPRESS_DELIVERY_RANK[b.deliveryType];
    if (rankDiff !== 0) return rankDiff;
    return a.idx - b.idx;
  });

  const winner = candidates[0];
  return {
    deliveryType: winner.deliveryType,
    price: winner.price,
    asks: winner.asks,
  };
}

/**
 * Express-first offer selection. When `forceImport` is true, falls back to any valid
 * price row (e.g. standard-only) so import can proceed when express rows are absent.
 */
export function selectStxOfferForImport(
  prices: unknown,
  options?: { forceImport?: boolean }
): SelectedStxOffer | null {
  const lanes = stxGalaxusExpressLanes();
  const express = selectStxActiveOffer(prices, { expressLanes: lanes });
  if (express) return express;
  if (!options?.forceImport) return null;

  const list = Array.isArray(prices) ? prices : [];
  const candidates: Array<SelectedStxOffer & { idx: number }> = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const row = list[idx] as Record<string, unknown>;
    const price = toNumber(row?.price);
    if (!price || price <= 0) continue;

    const asksRaw = toInt(row?.asks);
    const asks = asksRaw === null ? 0 : Math.max(0, asksRaw);
    const type = String(row?.type ?? "")
      .trim()
      .toLowerCase();
    // Forced import may fall back to standard, never to an express lane we do not sell.
    if (type.startsWith("express") && !lanes.has(type)) continue;
    let deliveryType: StxDeliveryType;
    if (type.includes("expedited")) deliveryType = "express_expedited";
    else if (type.startsWith("express")) deliveryType = "express_standard";
    else deliveryType = "standard";

    candidates.push({ deliveryType, price, asks, idx });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.price !== b.price) return a.price - b.price;
    return a.idx - b.idx;
  });

  const winner = candidates[0];
  return {
    deliveryType: winner.deliveryType,
    price: winner.price,
    asks: winner.asks,
  };
}
