/**
 * Normalized StockX market snapshot — the shape the rest of the codebase should
 * consume once the KicksDB-era readers are retired. Built from pckt.sh responses.
 */
import { pcktCurrencyForMarket } from "./config";
import type { PcktCatalogLane, PcktCatalogPriceItem, PcktCatalogProduct } from "./types";

/** Lower-case lane names shared with the legacy readers (`express_shipped`, …). */
export type StxLaneType = "standard" | "express_shipped" | "express_expedited" | "express_nextday" | string;

export type StxLane = {
  type: StxLaneType;
  lowestAsk: number | null;
  asks: number;
  bids: number;
  highestBid: number | null;
  updatedAt: string | null;
};

export type StxSizeSnapshot = {
  variantId: string;
  baseSize: string | null;
  baseType: string | null;
  sizes: Array<{ size: string; type: string }>;
  barcodes: Array<{ type: string; value: string }>;
  hidden: boolean;
  updatedAt: string | null;
  lanes: StxLane[];
};

export type StockxProductSnapshot = {
  productId: string;
  slug: string | null;
  sku: string | null;
  title: string | null;
  primaryTitle: string | null;
  secondaryTitle: string | null;
  brand: string | null;
  model: string | null;
  gender: string | null;
  productType: string | null;
  categories: string[];
  description: string | null;
  imageUrl: string | null;
  gallery: string[];
  gallery360: string[];
  link: string | null;
  traits: Array<{ name: string; value: string }>;
  rank: number | null;
  weeklyOrders: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  avgPrice: number | null;
  countryOfManufacture: string | null;
  analytics: PcktCatalogProduct["analytics"] | null;
  updatedAt: string | null;
  market: string;
  currency: string;
  sizes: StxSizeSnapshot[];
};

export function normalizeLaneType(raw: unknown): StxLaneType {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  if (typeof v === "string" && v.trim()) return [v.trim()];
  return [];
}

export function laneFromCatalog(lane: PcktCatalogLane): StxLane {
  const ask = num(lane.lowest_ask);
  return {
    type: normalizeLaneType(lane.type),
    lowestAsk: ask && ask > 0 ? ask : null,
    asks: Math.max(0, num(lane.asks) ?? 0),
    bids: Math.max(0, num(lane.bids) ?? 0),
    highestBid: num(lane.highest_bid),
    updatedAt: str(lane.updated_at),
  };
}

export function laneFromPriceItem(item: PcktCatalogPriceItem): StxLane {
  const ask = num(item.lowest_ask);
  return {
    type: normalizeLaneType(item.type),
    lowestAsk: ask && ask > 0 ? ask : null,
    asks: Math.max(0, num(item.number_of_asks) ?? 0),
    bids: Math.max(0, num(item.number_of_bids) ?? 0),
    highestBid: num(item.highest_bid),
    updatedAt: str(item.updated_at),
  };
}

export function snapshotFromCatalogProduct(p: PcktCatalogProduct, market: string): StockxProductSnapshot {
  const sizes: StxSizeSnapshot[] = (Array.isArray(p.variants) ? p.variants : [])
    .filter((v) => str(v?.id))
    .map((v) => ({
      variantId: String(v.id),
      baseSize: str(v.base_size),
      baseType: str(v.base_type),
      sizes: (Array.isArray(v.sizes) ? v.sizes : [])
        .map((s) => ({ size: str(s?.size) ?? "", type: str(s?.type) ?? "" }))
        .filter((s) => s.size && s.type),
      barcodes: (Array.isArray(v.barcodes) ? v.barcodes : [])
        .map((b) => ({ type: str(b?.identifier_type) ?? "", value: str(b?.identifier) ?? "" }))
        .filter((b) => b.type && b.value),
      hidden: Boolean(v.hidden),
      updatedAt: str(v.updated_at),
      lanes: (Array.isArray(v.price) ? v.price : []).map(laneFromCatalog),
    }));

  return {
    productId: String(p.id),
    slug: str(p.slug),
    sku: str(p.sku),
    title: str(p.title),
    primaryTitle: str(p.primary_title),
    secondaryTitle: str(p.secondary_title),
    brand: str(p.brand),
    model: str(p.model),
    gender: str(p.gender),
    productType: str(p.product_type),
    categories: strList(p.categories),
    description: str(p.description),
    imageUrl: str(p.image_url),
    gallery: strList(p.gallery),
    gallery360: strList(p.image_360),
    link: str(p.affiliate_url),
    traits: (Array.isArray(p.traits) ? p.traits : [])
      .map((t) => ({ name: str(t?.name) ?? "", value: str(t?.value) ?? "" }))
      .filter((t) => t.name),
    rank: num(p.rank),
    weeklyOrders: num(p.weekly_orders),
    minPrice: num(p.min_price),
    maxPrice: num(p.max_price),
    avgPrice: num(p.avg_price),
    countryOfManufacture: str(p.country_of_manufacture),
    analytics: p.analytics ?? null,
    updatedAt: str(p.updated_at),
    market: market.toUpperCase(),
    currency: pcktCurrencyForMarket(market),
    sizes,
  };
}

/** Group `/prices` rows: product id → variant id → lanes. */
export function lanesFromPriceItems(
  items: PcktCatalogPriceItem[]
): Map<string, Map<string, StxLane[]>> {
  const out = new Map<string, Map<string, StxLane[]>>();
  for (const item of items) {
    const pid = str(item?.stockx_product_id);
    const vid = str(item?.stockx_variant_id);
    if (!pid || !vid) continue;
    let byVariant = out.get(pid);
    if (!byVariant) {
      byVariant = new Map();
      out.set(pid, byVariant);
    }
    const lanes = byVariant.get(vid) ?? [];
    lanes.push(laneFromPriceItem(item));
    byVariant.set(vid, lanes);
  }
  return out;
}

/** Lowest buyable ask across lanes and total asks — what KicksDB exposed as lowest_ask / total_asks. */
/**
 * KicksDB semantics (checked against /v1/kdb on the same product): `lowest_ask` is the
 * STANDARD lane's ask when it has one, otherwise the cheapest other lane with asks;
 * `total_asks` sums every lane. Buying decisions use the per-lane selectors, not this.
 */
export function summarizeLanes(lanes: StxLane[]): { lowestAsk: number | null; totalAsks: number } {
  let lowest: number | null = null;
  let standard: number | null = null;
  let total = 0;
  for (const lane of lanes) {
    total += lane.asks;
    if (lane.asks > 0 && lane.lowestAsk != null && lane.lowestAsk > 0) {
      if (lane.type === "standard") standard = lane.lowestAsk;
      if (lowest == null || lane.lowestAsk < lowest) lowest = lane.lowestAsk;
    }
  }
  return { lowestAsk: standard ?? lowest, totalAsks: total };
}
