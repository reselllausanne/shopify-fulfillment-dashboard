import { extractBrand, extractImageUrl, pickPersistedKickdbSizes, pickString } from "@/galaxus/kickdb/extract";
import { kickdbVariantMatchesGtin, searchStockxProducts } from "@/galaxus/kickdb/client";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { gtinEquals } from "@/shopify/restock/gtinNormalize";
import { findBrandPageByGtin, serpApiSearch } from "@/shopify/restock/findBrandPageByGtin";
import { fetchNikeProduct } from "@/shopify/restock/parseNikeProduct";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { resolveGtinFromLocalSources } from "@/shopify/restock/scanRestockOrchestrator";
import type { CatalogCandidate } from "@/lib/warehouse/types";

/**
 * Live identification of a GTIN the warehouse tables do not know (scan → "which variant is this box?").
 * Same cascade as the restock page's scan, read-only, cheapest tier first, each tier isolated so a missing
 * key or a slow third party only skips that tier:
 *
 *   1. wider local tables (VariantMapping, STX/partner catalogs) — database, milliseconds;
 *   2. shop barcode (Shopify variant carrying that GTIN);
 *   3. KickDB search on the raw code (rarely indexed, kept because it costs one call);
 *   4. Barcodes.gg: a sneaker barcode catalogue, one call gives model + colourway + the size of THIS code. Metered
 *      (plan allowance), so it is the fallback when our tables, the shop and KickDB all miss;
 *   5. Google (SerpAPI) → official style code → KickDB search on that style → the variant whose barcode matches
 *      → else, for Nike, the brand page itself (one GTIN per size).
 *
 * Only a candidate whose size is tied to THIS exact code is returned: a model without its size is never offered.
 * Answers are cached (positive 1 h, negative 1 min) and concurrent scans of one code share one lookup, so ten
 * identical boxes cost one search. Confirming a candidate registers the GTIN alias: the next scan is a table hit.
 */

const TIER_BUDGET_MS = 6_000;
const HIT_TTL_MS = 60 * 60_000;
const MISS_TTL_MS = 60_000;
const MAX_CACHE = 500;

type LiveDeps = {
  localSources: typeof resolveGtinFromLocalSources;
  /** Raw Barcodes.gg answer for a code (null = not in their catalogue). Throws when not configured. */
  barcodesGg: (gtin: string) => Promise<any | null>;
  shopifyByGtin: typeof findShopifyVariantByGtin;
  kickdbSearch: typeof searchStockxProducts;
  brandPage: (gtin: string) => ReturnType<typeof findBrandPageByGtin> | null;
  nikePage: typeof fetchNikeProduct;
  /** Main picture of a shop product (the operator checks the box against it). Null when none / unavailable. */
  shopImage: (productId: string) => Promise<string | null>;
};

/** https://barcodes.gg/guide/docs/api-instructions/lookup-barcode/ : not found is HTTP 200 with `error: true`. */
async function barcodesGgLookup(gtin: string): Promise<any | null> {
  const token = process.env.BARCODES_GG_API_KEY?.trim();
  if (!token) throw new Error("BARCODES_GG_API_KEY missing");
  const res = await fetch(`https://barcodes.gg/api/v2/barcode/lookup/${encodeURIComponent(gtin)}?fields=*`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIER_BUDGET_MS - 500),
  });
  if (res.status === 400) return null; // not a valid barcode for them
  if (!res.ok) {
    // 403 = token out of requests (their message says so): surfaced in the server log, never the token.
    const detail = await res.json().then((j: any) => String(j?.message ?? "")).catch(() => "");
    throw new Error(`Barcodes.gg HTTP ${res.status}${detail ? ` : ${detail.slice(0, 120)}` : ""}`);
  }
  const data = await res.json();
  return data?.error ? null : data;
}

async function shopProductImage(productId: string): Promise<string | null> {
  const { data } = await shopifyGraphQL<{ product: { featuredImage: { url: string } | null } | null }>(
    `query WarehouseProductImage($id: ID!) { product(id: $id) { featuredImage { url } } }`,
    { id: productId }
  );
  return data?.product?.featuredImage?.url ?? null;
}

const defaultDeps: LiveDeps = {
  localSources: resolveGtinFromLocalSources,
  barcodesGg: barcodesGgLookup,
  shopifyByGtin: findShopifyVariantByGtin,
  kickdbSearch: searchStockxProducts,
  brandPage: (gtin) => {
    const key = process.env.SERPAPI_KEY?.trim();
    return key ? findBrandPageByGtin(gtin, serpApiSearch(key)) : null;
  },
  nikePage: fetchNikeProduct,
  shopImage: shopProductImage,
};

function withBudget<T>(work: Promise<T>, ms = TIER_BUDGET_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("tier timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const sizeFields = (sizeUs: string | null, sizeEu: string | null) => ({
  sizeSystem: sizeUs ? "US" : sizeEu ? "EU" : null,
  sizeLabel: sizeUs ? `US ${sizeUs}` : sizeEu ? `EU ${sizeEu}` : null,
  sizeEu,
  sizeUs,
});

const base = (gtin: string, source: CatalogCandidate["source"]): CatalogCandidate => ({
  source,
  gtin,
  brand: null,
  name: "",
  styleCode: null,
  colorway: null,
  sizeSystem: null,
  sizeLabel: null,
  sizeEu: null,
  sizeUs: null,
  imageUrl: null,
  kickdbVariantId: null,
  supplierVariantId: null,
});

async function tierLocal(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const hit = await d.localSources(gtin);
  const name = hit?.title ?? hit?.styleSku;
  if (!hit || !name) return [];
  const size = hit.sizeEu ?? hit.sizeUs;
  if (!size) return []; // a model without its size cannot identify a box
  const kick = hit.source === "kickdb-variant" || hit.source === "variant-mapping-kickdb";
  return [
    {
      ...base(gtin, kick ? "KICKDB" : "SUPPLIER_VARIANT"),
      brand: hit.brand,
      name,
      styleCode: hit.styleSku,
      imageUrl: hit.image,
      // KickDB gives typed sizes; supplier / partner labels are kept exactly as written (no blind conversion).
      ...(kick ? sizeFields(hit.sizeUs, hit.sizeEu) : { sizeLabel: size }),
    },
  ];
}

async function tierBarcodesGg(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const data = await d.barcodesGg(gtin);
  const product = data?.product;
  const name = pickString(product?.product_name);
  if (!product || !name) return [];
  const size = data?.barcode?.product_size ?? {};
  const label = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v).trim());
  const sizeUs = label(size.us);
  const sizeEu = label(size.eu);
  if (!sizeUs && !sizeEu) return []; // the size is what makes the code a pair, not a model
  return [
    {
      ...base(gtin, "ONLINE"),
      brand: pickString(product.product_brand),
      name,
      styleCode: pickString(product.product_style_code),
      colorway: pickString(product.product_colorway),
      imageUrl: pickString(product.product_image),
      ...sizeFields(sizeUs, sizeEu),
    },
  ];
}

async function tierShop(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const { match } = await d.shopifyByGtin(gtin);
  if (!match) return [];
  const name = match.productTitle ?? match.sku;
  const size = match.variantTitle?.trim();
  if (!name || !size || /^default title$/i.test(size)) return [];
  // The picture is a courtesy: a failure or a slow answer never costs the identification.
  const imageUrl = await withBudget(d.shopImage(match.productId), 3_000).catch(() => null);
  return [
    {
      ...base(gtin, "ONLINE"),
      name,
      styleCode: match.sku,
      imageUrl,
      // The shop catalog titles its variants with the EU size.
      ...sizeFields(null, size),
    },
  ];
}

/** Every GTIN a KickDB variant lists (gtin, ean, identifiers[] or {type: id}): the regional codes of ONE size (W-51). */
export function kickdbVariantGtins(variant: any): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const t = typeof v === "string" ? v.trim() : "";
    if (/^\d{8,14}$/.test(t)) out.add(t);
  };
  add(variant?.gtin);
  add(variant?.ean);
  const ids = variant?.identifiers;
  if (Array.isArray(ids)) for (const i of ids) add(typeof i === "string" ? i : i?.identifier);
  else if (ids && typeof ids === "object") for (const v of Object.values(ids)) (Array.isArray(v) ? v : [v]).forEach(add);
  return [...out];
}

function candidatesFromKickdbProducts(gtin: string, products: any[]): CatalogCandidate[] {
  const out: CatalogCandidate[] = [];
  for (const product of products) {
    const variants: any[] = Array.isArray(product?.variants) ? product.variants : [];
    for (const variant of variants) {
      if (!kickdbVariantMatchesGtin(variant, gtin)) continue;
      const { sizeEu, sizeUs } = pickPersistedKickdbSizes(variant);
      if (!sizeEu && !sizeUs) continue;
      out.push({
        ...base(gtin, "KICKDB"),
        brand: extractBrand(product),
        name: pickString(product.title, product.name) ?? pickString(product.sku, product.slug) ?? "",
        styleCode: pickString(product.sku, product.style_id, product.styleId),
        colorway: pickString(product.colorway, product.color),
        imageUrl: extractImageUrl(product),
        ...sizeFields(sizeUs, sizeEu),
        altGtins: kickdbVariantGtins(variant).filter((g) => !gtinEquals(g, gtin)),
      });
    }
  }
  return out;
}

async function tierKickdbRaw(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const res = await d.kickdbSearch(gtin, { includeVariants: true });
  return candidatesFromKickdbProducts(gtin, res?.data ?? []);
}

async function tierBrandPage(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const pending = d.brandPage(gtin);
  if (!pending) throw new Error("SERPAPI_KEY missing");
  const found = await pending;
  if (!found.ok || !found.styleCode) return [];

  // Style code → KickDB (full variants) → the size whose barcode is this code.
  try {
    const res = await d.kickdbSearch(found.styleCode, { includeVariants: true });
    const hits = candidatesFromKickdbProducts(gtin, (res?.data ?? []).slice(0, 8));
    if (hits.length) return hits;
  } catch {
    // KickDB unavailable / unknown style: the brand page below may still answer.
  }

  if (found.brand === "nike" && found.url) {
    const page = await d.nikePage(found.url);
    const size = page.sizes.find((s) => gtinEquals(s.gtin, gtin));
    if (!size) return [];
    return [
      {
        ...base(gtin, "ONLINE"),
        brand: page.brand || "Nike",
        name: page.name,
        styleCode: page.sku || found.styleCode,
        colorway: page.color,
        imageUrl: page.images[0] ?? null,
        ...sizeFields(null, size.euSize),
      },
    ];
  }
  return [];
}

/**
 * Tiers in order; the first one that identifies the variant wins. Exported for tests (injectable deps).
 * Throws when no online tier could answer at all (no key, no network): the caller reports "lookup failed",
 * which is not the same as "searched, nothing found", and a failure is never cached.
 */
export async function lookupGtinOnline(gtin: string, deps: Partial<LiveDeps> = {}): Promise<CatalogCandidate[]> {
  const d: LiveDeps = { ...defaultDeps, ...deps };
  let onlineAnswered = 0;
  const tiers: [(g: string, deps: LiveDeps) => Promise<CatalogCandidate[]>, boolean][] = [
    [tierLocal, false],
    [tierShop, true],
    [tierKickdbRaw, true],
    [tierBarcodesGg, true],
    [tierBrandPage, true],
  ];
  for (const [tier, online] of tiers) {
    try {
      const found = await withBudget(tier(gtin, d));
      if (online) onlineAnswered++;
      if (found.length) return found;
    } catch (error) {
      // One tier failing (missing key, rate limit, timeout) never blocks the next one.
      console.warn("[WAREHOUSE][GTIN-LOOKUP] tier failed", { tier: tier.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (onlineAnswered === 0) throw new Error("no online source answered");
  return [];
}

const cache = new Map<string, { at: number; ttl: number; value: CatalogCandidate[] }>();
const inflight = new Map<string, Promise<CatalogCandidate[]>>();

/** Cached + de-duplicated lookup, plugged into the warehouse by the API route. */
export async function cachedLookupGtinOnline(gtin: string): Promise<CatalogCandidate[]> {
  const hit = cache.get(gtin);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  const running = inflight.get(gtin);
  if (running) return running;
  const work = lookupGtinOnline(gtin)
    .then((value) => {
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
      cache.set(gtin, { at: Date.now(), ttl: value.length ? HIT_TTL_MS : MISS_TTL_MS, value });
      return value;
    })
    .finally(() => inflight.delete(gtin));
  inflight.set(gtin, work);
  return work;
}

export function clearGtinLookupCache(): void {
  cache.clear();
}
