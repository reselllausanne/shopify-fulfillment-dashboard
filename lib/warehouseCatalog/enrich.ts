import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { productFromGtinSearch, serpApiSearch } from "@/shopify/restock/findBrandPageByGtin";
import { brandFromName, uniqueImages } from "./plan";
import { cleanOnlineName, isJunkName, isMarketplaceImage, isThumbnailUrl } from "./onlineName";

/**
 * Online data for a barcode of our shelf the catalogue lacks (pictures, brand, a clean name, a price), from the
 * cheapest and surest source first:
 *   1. our shop: the Shopify product carrying this barcode (title, vendor, every picture, variant price);
 *   2. Google by barcode (SerpAPI, one call): the page or shop that sells exactly this code → name, brand;
 *   3. Google Images (SerpAPI, one or two calls): full-size pictures whose title names the model (style code or most
 *      of the name words), never a look-alike.
 * Each source is isolated: a missing key or a timeout skips it. The result is stored (WarehouseCatalogEnrichment)
 * and retried a day later when nothing was found.
 */

export type EnrichInput = { gtin: string; name: string | null; brand: string | null; styleCode: string | null };
export type EnrichResult = {
  status: "FOUND" | "PARTIAL" | "NOT_FOUND";
  brand: string | null;
  name: string | null;
  images: string[];
  shopPriceChf: number | null;
  sources: string[];
  errors: string[];
};

type ImageHit = { original: string; title: string; width: number; height: number };

export type EnrichDeps = {
  shop: (gtin: string) => Promise<{ title: string | null; vendor: string | null; images: string[]; priceChf: number | null } | null>;
  googleByGtin: (gtin: string) => Promise<{ name: string | null; brand: string | null; imageUrl: string | null } | null>;
  googleImages: (query: string) => Promise<ImageHit[]>;
};

const PRODUCT_QUERY = `query WarehouseCatalogShopProduct($id: ID!) {
  product(id: $id) { title vendor images(first: 10) { nodes { url width } } }
}`;

async function shopProduct(gtin: string) {
  const found = await findShopifyVariantByGtin(gtin);
  const v = found.match;
  if (!v?.productId) return null;
  const res = await shopifyGraphQL<{ product: { title: string | null; vendor: string | null; images: { nodes: { url: string; width: number | null }[] } } | null }>(PRODUCT_QUERY, { id: v.productId });
  const p = (res as any)?.data?.product ?? null;
  return {
    title: p?.title ?? v.productTitle ?? null,
    vendor: p?.vendor ?? null,
    // A page made from a search thumbnail (92 px) must not hand it on as a photo.
    images: (p?.images?.nodes ?? [])
      .filter((n: { url: string; width: number | null }) => n.url && (n.width == null || n.width >= 500))
      .map((n: { url: string }) => n.url),
    priceChf: v.price != null && v.price > 0 ? v.price : null,
  };
}

function serpKey(): string {
  const key = String(process.env.SERPAPI_KEY ?? process.env.SERPAPI_API_KEY ?? "").trim();
  if (!key) throw new Error("SERPAPI_KEY absent");
  return key;
}

async function googleByGtin(gtin: string) {
  const results = await serpApiSearch(serpKey())(`"${gtin}"`);
  const p = productFromGtinSearch(gtin, results);
  return p ? { name: p.name, brand: p.brand, imageUrl: p.imageUrl } : null;
}

async function googleImages(query: string): Promise<ImageHit[]> {
  const url = `https://serpapi.com/search.json?engine=google_images&q=${encodeURIComponent(query)}&api_key=${encodeURIComponent(serpKey())}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
  if (!res.ok) throw new Error(`SerpAPI images HTTP ${res.status}`);
  const data = (await res.json()) as { images_results?: Array<{ original?: string; title?: string; original_width?: number; original_height?: number }> };
  return (data.images_results ?? [])
    .filter((r) => r.original)
    .map((r) => ({ original: String(r.original), title: String(r.title ?? ""), width: Number(r.original_width) || 0, height: Number(r.original_height) || 0 }));
}

export const defaultEnrichDeps: EnrichDeps = { shop: shopProduct, googleByGtin, googleImages };

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

/**
 * A picture is kept only when its title names THIS model: the style code (spaces/dashes ignored), or at least 60 % of
 * the name's words. Large enough for a product page (≥ 600 px), a photo format, not a marketplace collage.
 */
export function pickModelImages(hits: ImageHit[], input: { name: string | null; styleCode: string | null; gtin: string }, max = 4): string[] {
  const code = String(input.styleCode ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const nameWords = [...new Set(words(String(input.name ?? "")))];
  const out: string[] = [];
  for (const h of hits) {
    if (h.width && h.width < 600) continue;
    // Someone's listing photo (eBay, Vinted…) or a search thumbnail: never a product page picture.
    if (isMarketplaceImage(h.original) || isThumbnailUrl(h.original)) continue;
    if (!/\.(jpe?g|png|webp)(\?|$)/i.test(h.original) && !/images|img|media|cdn/i.test(h.original)) continue;
    const title = h.title.toLowerCase();
    const flat = title.replace(/[^a-z0-9]/g, "");
    const byCode = code.length >= 5 && flat.includes(code);
    const byGtin = flat.includes(input.gtin);
    const tw = new Set(words(title));
    const share = nameWords.length ? nameWords.filter((w) => tw.has(w)).length / nameWords.length : 0;
    if (byCode || byGtin || share >= 0.6) out.push(h.original);
    if (out.length >= max) break;
  }
  return out;
}

export async function enrichBarcode(input: EnrichInput, deps: EnrichDeps = defaultEnrichDeps): Promise<EnrichResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  let brand = input.brand;
  let name: string | null = null;
  // A listing name ("… - BRICKshop LEGO 4090…", "Happy Plugs. Varenummer") is cleaned before it names or searches.
  const usable = (n: string | null | undefined, b: string | null | undefined) => {
    const c = cleanOnlineName(n);
    return c && !isJunkName(c, b) ? c : null;
  };
  const inputName = usable(input.name, input.brand);
  let images: string[] = [];
  let shopPriceChf: number | null = null;

  try {
    const shop = await deps.shop(input.gtin);
    if (shop) {
      sources.push("boutique");
      name = usable(shop.title, shop.vendor) ?? name;
      brand = brand ?? shop.vendor ?? null;
      images = uniqueImages([images, shop.images]);
      shopPriceChf = shop.priceChf;
    }
  } catch (e) {
    errors.push(`boutique: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!name || !brand || images.length === 0) {
    try {
      const g = await deps.googleByGtin(input.gtin);
      if (g) {
        sources.push("google");
        brand = brand ?? g.brand;
        name = name ?? usable(g.name, brand);
      }
    } catch (e) {
      errors.push(`google: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (images.length === 0) {
    const ref = { name: name ?? inputName, styleCode: input.styleCode, gtin: input.gtin };
    // The clean model name finds the brand's own photos (lego.com 800 px); the bare barcode rarely does.
    const byName = ref.name ? [ref.name.toLowerCase().startsWith(String(brand ?? "").toLowerCase()) ? null : brand, ref.name, input.styleCode].filter(Boolean).join(" ") : "";
    const queries = [byName, input.gtin].filter((s) => s.trim().length > 3);
    for (const query of queries) {
      try {
        const picked = pickModelImages(await deps.googleImages(query), ref);
        if (picked.length) {
          sources.push("google-images");
          images = uniqueImages([images, picked]);
          break;
        }
      } catch (e) {
        errors.push(`google-images: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
  }

  brand = brand ?? brandFromName(name ?? input.name);
  const status: EnrichResult["status"] = images.length && brand ? "FOUND" : images.length || brand || name ? "PARTIAL" : "NOT_FOUND";
  return { status, brand: brand ?? null, name, images, shopPriceChf, sources, errors };
}
