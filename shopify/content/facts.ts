/**
 * Product facts: the only material the writer may use.
 *
 * Sources: the Shopify product (title, brand, category, our StockX metafields),
 * the cached StockX catalog and the cached GOAT catalog (both via pckt).
 * The English source descriptions are facts to draw on, never text to copy.
 */
import { pcktClient, PcktNotFoundError } from "@/pckt/client";

export type ShopifyProductInput = {
  id: string;
  handle: string;
  title: string;
  vendor: string;
  productType?: string | null;
  category?: { fullName?: string | null } | null;
  colorway?: { value?: string | null } | null;
  style?: { value?: string | null } | null;
  release?: { value?: string | null } | null;
  mediaCount?: { count?: number | null } | null;
  variants?: Array<{ title?: string | null; inventoryQuantity?: number | null }>;
  /** Only in the light export used for the long tail (`factsFromShopify`). */
  model?: { value?: string | null } | null;
  country?: { value?: string | null } | null;
  featuredMedia?: { preview?: { image?: { url?: string | null } | null } | null } | null;
};

export type ProductFacts = {
  shopifyId: string;
  handle: string;
  title: string;
  brand: string;
  kind: "shoe" | "clothing" | "other";
  category: string | null;
  model: string | null;
  colorway: string | null;
  mainColor: string | null;
  styleCode: string | null;
  releaseDate: string | null;
  gender: string | null;
  countryOfManufacture: string | null;
  designer: string | null;
  sourceTexts: { stockx: string | null; goat: string | null };
  sizesInStock: string[];
  heroImageUrl: string | null;
  imageCount: number;
  sources: { stockx: boolean; goat: boolean };
};

const GENERIC_STOCKX_TEXT = /^(découvrez|discover)\b/i;

function clean(value: unknown): string | null {
  const s = String(value ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return s ? s : null;
}

export function normalizeStyleCode(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s/]+/g, "-");
}

function kindOf(category: string | null, productType: string | null): ProductFacts["kind"] {
  const c = `${category ?? ""} ${productType ?? ""}`.toLowerCase();
  if (/shoes|sneaker|chaussure|boots|sandals/.test(c)) return "shoe";
  if (/clothing|streetwear|apparel|jacket|hoodie/.test(c)) return "clothing";
  return "other";
}

function isoDate(value: unknown): string | null {
  const m = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

type StockxRow = {
  slug?: string;
  sku?: string;
  model?: string;
  gender?: string;
  description?: string;
  image_url?: string;
  image_360?: string[] | string | null;
  gallery?: string[];
  country_of_manufacture?: string;
  traits?: Array<{ name: string; value: string }>;
};
type GoatRow = {
  goat_id?: number | string;
  id?: number | string;
  slug?: string | null;
  sku?: string | null;
  colorway?: string | null;
  color?: string | null;
  description?: string | null;
  designer?: string | null;
  release_date?: string | null;
  images?: string[] | null;
};

async function stockxProduct(handle: string, styleCode: string | null): Promise<StockxRow | null> {
  const client = pcktClient();
  try {
    return (await client.getCatalogProduct(handle)) as StockxRow;
  } catch (e) {
    if (!(e instanceof PcktNotFoundError)) throw e;
  }
  if (!styleCode) return null;
  const res = await client.searchCatalog(styleCode);
  const rows = (res.products ?? res.items ?? []) as StockxRow[];
  const hit = rows.find((r) => normalizeStyleCode(r.sku) === normalizeStyleCode(styleCode));
  if (!hit?.slug) return null;
  return (await client.getCatalogProduct(hit.slug)) as StockxRow;
}

async function goatProduct(styleCode: string | null): Promise<GoatRow | null> {
  if (!styleCode) return null;
  const client = pcktClient();
  const res = await client.get<GoatRow[] | { items?: GoatRow[] }>("/v1/catalog/goat/search", {
    query: styleCode,
    market: "US",
  });
  const rows = Array.isArray(res) ? res : (res?.items ?? []);
  const hit = rows.find((r) => normalizeStyleCode(r.sku) === normalizeStyleCode(styleCode));
  if (!hit || (hit.id == null && !hit.slug)) return null;
  return client.get<GoatRow>("/v1/catalog/goat/product", { id: String(hit.id ?? hit.slug), market: "US" });
}

function trait(row: StockxRow | null, name: string): string | null {
  const t = row?.traits?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return clean(t?.value);
}

function heroImage(row: StockxRow | null, goat: GoatRow | null): string | null {
  const goatImg = goat?.images?.find((u) => /^https:\/\//.test(String(u)));
  if (goatImg) return goatImg;
  const u = row?.image_url;
  if (!u || /placeholder/i.test(u)) return null;
  return u.replace(/([?&])w=\d+/, "$1w=800").replace(/([?&])h=\d+/, "$1h=600").replace(/([?&])dpr=\d+/, "$1dpr=1");
}

export async function buildFacts(product: ShopifyProductInput): Promise<ProductFacts> {
  const styleFromShop = clean(product.style?.value);
  const stockx = await stockxProduct(product.handle, styleFromShop).catch(() => null);
  const styleCode = styleFromShop ?? clean(stockx?.sku);
  const goat = await goatProduct(styleCode).catch(() => null);

  const category = clean(product.category?.fullName);
  const stockxText = clean(stockx?.description);
  return {
    shopifyId: product.id,
    handle: product.handle,
    title: product.title.trim(),
    brand: product.vendor.trim(),
    kind: kindOf(category, product.productType ?? null),
    category,
    model: clean(stockx?.model),
    colorway: clean(product.colorway?.value) ?? trait(stockx, "Colorway") ?? clean(goat?.colorway),
    mainColor: clean(goat?.color),
    styleCode,
    releaseDate: isoDate(product.release?.value) ?? isoDate(trait(stockx, "Release Date")) ?? isoDate(goat?.release_date),
    gender: clean(stockx?.gender),
    countryOfManufacture: clean(stockx?.country_of_manufacture),
    designer: clean(goat?.designer),
    sourceTexts: {
      stockx: stockxText && !GENERIC_STOCKX_TEXT.test(stockxText) ? stockxText : null,
      goat: clean(goat?.description),
    },
    sizesInStock: (product.variants ?? [])
      .filter((v) => (v.inventoryQuantity ?? 0) > 0)
      .map((v) => String(v.title ?? "").trim())
      .filter(Boolean),
    heroImageUrl: heroImage(stockx, goat),
    imageCount: product.mediaCount?.count ?? 0,
    sources: { stockx: Boolean(stockx), goat: Boolean(goat) },
  };
}

/**
 * Facts from the Shopify product alone: no call to pckt, so no data credit is spent.
 * Used for the long tail of the catalogue; the page then rests on the product's own
 * fields and its photo.
 */
export function factsFromShopify(product: ShopifyProductInput): ProductFacts {
  const category = clean(product.category?.fullName);
  const photo = clean(product.featuredMedia?.preview?.image?.url);
  return {
    shopifyId: product.id,
    handle: product.handle,
    title: product.title.trim(),
    brand: product.vendor.trim(),
    kind: kindOf(category, product.productType ?? null),
    category,
    model: clean(product.model?.value),
    colorway: clean(product.colorway?.value),
    mainColor: null,
    styleCode: clean(product.style?.value),
    releaseDate: isoDate(product.release?.value),
    gender: null,
    countryOfManufacture: clean(product.country?.value),
    designer: null,
    sourceTexts: { stockx: null, goat: null },
    sizesInStock: [],
    heroImageUrl: photo ? photo.replace(/\?.*$/, "") + "?width=1000" : null,
    imageCount: product.mediaCount?.count ?? 0,
    sources: { stockx: false, goat: false },
  };
}

/**
 * A page needs something to describe: a source text or a photo.
 * With neither, the product is skipped and listed, never written from its name alone.
 */
export function hasEnoughFacts(f: ProductFacts): boolean {
  return Boolean(f.sourceTexts.stockx || f.sourceTexts.goat || f.heroImageUrl);
}

/** Everything the texts are allowed to mention, as one lowercase string (for the validator). */
export function factsBlob(f: ProductFacts): string {
  return [
    f.title,
    f.brand,
    f.model,
    f.colorway,
    f.mainColor,
    f.styleCode,
    f.releaseDate,
    f.designer,
    f.category,
    f.sourceTexts.stockx,
    f.sourceTexts.goat,
  ]
    .filter(Boolean)
    .join(" \n ")
    .toLowerCase();
}
