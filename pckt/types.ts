/**
 * pckt.sh response shapes, as observed on the CH market (fixtures in __fixtures__/).
 * Only the fields we read are typed; the rest stays open.
 */

export type PcktSizeLabel = { size: string; type: string };

export type PcktBarcode = { identifier_type: string; identifier: string };

/** One delivery lane of one size: STANDARD, EXPRESS_SHIPPED, EXPRESS_EXPEDITED, EXPRESS_NEXTDAY. */
export type PcktCatalogLane = {
  type: string;
  market: string;
  lowest_ask: number;
  asks: number;
  bids: number;
  highest_bid: number;
  updated_at: string;
};

export type PcktCatalogVariant = {
  id: string;
  hidden: boolean;
  base_size: string;
  base_type: string;
  sizes: PcktSizeLabel[];
  barcodes: PcktBarcode[];
  price: PcktCatalogLane[];
  updated_at: string;
};

export type PcktCatalogAnalytics = {
  last_90_days?: { range_high?: number; sales_count?: number; average_price?: number; range_low?: number };
  annual?: {
    range_high?: number;
    volatility?: number;
    range_low?: number;
    average_price?: number;
    annual_high?: number;
    sales_count?: number;
    price_premium?: number;
    total_dollars?: number;
    annual_low?: number;
  };
};

export type PcktCatalogProduct = {
  id: string;
  slug: string;
  sku: string;
  title: string;
  primary_title?: string;
  secondary_title?: string;
  brand: string;
  model?: string;
  gender?: string;
  product_type?: string;
  categories?: string[];
  brand_categories?: string[];
  description?: string;
  image_url?: string;
  gallery?: string[];
  image_360?: string[] | string | null;
  affiliate_url?: string;
  traits?: Array<{ name: string; value: string }>;
  rank?: number;
  weekly_orders?: number;
  min_price?: number;
  max_price?: number;
  avg_price?: number;
  country_of_manufacture?: string;
  listing_type?: string;
  analytics?: PcktCatalogAnalytics;
  updated_at: string;
  variants: PcktCatalogVariant[];
  [key: string]: unknown;
};

/** GET /v1/catalog/stockx/prices: one row per (size, lane). */
export type PcktCatalogPriceItem = {
  stockx_product_id: string;
  stockx_variant_id: string;
  type: string;
  number_of_asks: number;
  number_of_bids: number;
  lowest_ask: number;
  highest_bid: number;
  market: string;
  variant?: { base_size?: string; base_type?: string };
  updated_at: string;
};

export type PcktCatalogProductsPage = { products: PcktCatalogProduct[]; cursor?: string | null };

export type PcktChangeSource =
  | "DATA_FEED_SOURCE_STOCKX_PRODUCT"
  | "DATA_FEED_SOURCE_STOCKX_PRICE"
  | "DATA_FEED_SOURCE_GOAT_PRODUCT"
  | "DATA_FEED_SOURCE_GOAT_PRICE";

export type PcktChangeEntry = {
  product_id: string;
  type: "DATA_FEED_ENTRY_TYPE_NEW" | "DATA_FEED_ENTRY_TYPE_UPDATE" | string;
  cursor: string;
};

/** Newest first; `cursor` is the oldest entry of the page (pass it back to go further back). */
export type PcktChangesResponse = { logs: PcktChangeEntry[]; cursor?: string | null };

export type PcktSearchItem = {
  id: string;
  slug: string;
  sku?: string;
  title?: string;
  brand?: string;
  model?: string;
  product_type?: string;
  image_url?: string;
  rank?: number;
  weekly_orders?: number;
  lowest_ask?: number;
  link?: string;
};

export type PcktSearchResponse = { products?: PcktSearchItem[]; items?: PcktSearchItem[]; [key: string]: unknown };
