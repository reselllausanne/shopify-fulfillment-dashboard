/**
 * Render a StockX snapshot in the KicksDB product JSON shape.
 *
 * `KickDBProduct.rawJson`, the Python product creator (/api/kickdb/fresh), the lane
 * selectors and the image resolver all read that shape. Producing it ourselves lets
 * every consumer run unchanged on pckt.sh data while they are migrated to the
 * snapshot one by one. Extra fields (bids, per-lane updated_at) are carried along.
 */
import { summarizeLanes, type StockxProductSnapshot, type StxLane } from "./snapshot";

export type CompatPriceRow = {
  type: string;
  price: number;
  asks: number;
  bids: number;
  highest_bid: number | null;
  updated_at: string | null;
};

export type CompatVariant = {
  id: string;
  size: string | null;
  size_type: string | null;
  sizes: Array<{ size: string; type: string }>;
  lowest_ask: number;
  total_asks: number;
  hidden: boolean;
  updated_at: string | null;
  identifiers: Array<{ identifier: string; identifier_type: string }>;
  prices: CompatPriceRow[];
  currency: string;
  market: string;
};

export type CompatProductPayload = Record<string, unknown> & {
  id: string;
  variants: CompatVariant[];
};

export function compatPriceRows(lanes: StxLane[]): CompatPriceRow[] {
  return lanes.map((lane) => ({
    type: lane.type,
    price: lane.lowestAsk ?? 0,
    asks: lane.asks,
    bids: lane.bids,
    highest_bid: lane.highestBid,
    updated_at: lane.updatedAt,
  }));
}

export function toCompatProductPayload(s: StockxProductSnapshot): CompatProductPayload {
  const variants: CompatVariant[] = s.sizes.map((size) => {
    const { lowestAsk, totalAsks } = summarizeLanes(size.lanes);
    return {
      id: size.variantId,
      size: size.baseSize,
      size_type: size.baseType,
      sizes: size.sizes,
      lowest_ask: lowestAsk ?? 0,
      total_asks: totalAsks,
      hidden: size.hidden,
      updated_at: size.updatedAt,
      identifiers: size.barcodes.map((b) => ({ identifier: b.value, identifier_type: b.type })),
      prices: compatPriceRows(size.lanes),
      currency: s.currency,
      market: s.market,
    };
  });

  const stats = s.analytics
    ? {
        annual_high: s.analytics.annual?.annual_high ?? null,
        annual_low: s.analytics.annual?.annual_low ?? null,
        annual_range_high: s.analytics.annual?.range_high ?? null,
        annual_range_low: s.analytics.annual?.range_low ?? null,
        annual_sales_count: s.analytics.annual?.sales_count ?? null,
        annual_average_price: s.analytics.annual?.average_price ?? null,
        annual_volatility: s.analytics.annual?.volatility ?? null,
        annual_price_premium: s.analytics.annual?.price_premium ?? null,
        annual_total_dollars: s.analytics.annual?.total_dollars ?? null,
        last_90_days_range_high: s.analytics.last_90_days?.range_high ?? null,
        last_90_days_range_low: s.analytics.last_90_days?.range_low ?? null,
        last_90_days_sales_count: s.analytics.last_90_days?.sales_count ?? null,
        last_90_days_average_price: s.analytics.last_90_days?.average_price ?? null,
      }
    : null;

  return {
    id: s.productId,
    title: s.title,
    primary_title: s.primaryTitle,
    secondary_title: s.secondaryTitle,
    brand: s.brand,
    model: s.model,
    gender: s.gender,
    description: s.description,
    image: s.imageUrl,
    image_url: s.imageUrl,
    gallery: s.gallery,
    gallery_360: s.gallery360,
    sku: s.sku,
    slug: s.slug,
    product_type: s.productType,
    category: s.categories[0] ?? null,
    categories: s.categories,
    link: s.link,
    rank: s.rank,
    weekly_orders: s.weeklyOrders,
    min_price: s.minPrice,
    max_price: s.maxPrice,
    avg_price: s.avgPrice,
    country_of_manufacture: s.countryOfManufacture,
    traits: s.traits.map((t) => ({ trait: t.name, name: t.name, value: t.value })),
    statistics: stats,
    updated_at: s.updatedAt,
    market: s.market,
    currency: s.currency,
    source: "pckt",
    variants,
  };
}

/**
 * Price tick: replace the lanes of a stored compat payload with fresh ones.
 * A size present in the payload but absent from `lanesByVariant` has no row left at
 * pckt (no ask on any lane): its lanes are cleared so the lost offer is zero-stocked.
 */
export function applyLanesToCompatPayload(
  existing: Record<string, unknown>,
  lanesByVariant: Map<string, StxLane[]>,
  tickAt: string
): CompatProductPayload {
  const variants = Array.isArray(existing.variants) ? (existing.variants as Array<Record<string, unknown>>) : [];
  const next = variants.map((v) => {
    const id = String(v.id ?? "");
    const lanes = lanesByVariant.get(id) ?? [];
    const { lowestAsk, totalAsks } = summarizeLanes(lanes);
    return {
      ...v,
      lowest_ask: lowestAsk ?? 0,
      total_asks: totalAsks,
      prices: compatPriceRows(lanes),
      updated_at: lanes[0]?.updatedAt ?? tickAt,
    };
  });
  return { ...existing, id: String(existing.id), variants: next as unknown as CompatVariant[], price_tick_at: tickAt };
}
