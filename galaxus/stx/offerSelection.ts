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

const EXPRESS_DELIVERY_RANK: Record<StxDeliveryType, number> = {
  express_expedited: 0,
  express_standard: 1,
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

export function selectStxActiveOffer(prices: unknown): SelectedStxOffer | null {
  const list = Array.isArray(prices) ? prices : [];
  const candidates: Array<SelectedStxOffer & { idx: number }> = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const row = list[idx] as any;
    const deliveryType = normalizeDeliveryType(row?.type);
    if (!deliveryType) continue;

    const price = toNumber(row?.price);
    const asks = toInt(row?.asks);
    if (!price || price <= 0) continue;
    // A lane with no ask cannot be bought: it is not an offer.
    if (asks === null || asks < 1) continue;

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
  const express = selectStxActiveOffer(prices);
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
