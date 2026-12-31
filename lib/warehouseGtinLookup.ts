import { extractBrand, extractImageUrl, pickPersistedKickdbSizes, pickString } from "@/galaxus/kickdb/extract";
import { kickdbVariantMatchesGtin, searchPcktProductsByBarcode, searchStockxProducts, searchUnifiedGtins, type UnifiedGtinHit } from "@/galaxus/kickdb/client";
import { stxDataSource } from "@/pckt/config";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { gtinEquals } from "@/shopify/restock/gtinNormalize";
import { findBrandPageByGtin, productFromGtinSearch, serpApiSearch, sizeFromShopifyStorePages, type SearchResult } from "@/shopify/restock/findBrandPageByGtin";
import { cleanRetailName, fetchShopHtml, productLinks, variantForGtin, variantsFromProductHtml } from "@/lib/warehouseProductPage";
import { ownDataByGtin, ownDataByText } from "@/lib/warehouseGtinEverywhere";
import { kindOf } from "@/lib/warehouseChannelStock/createMissingPlan";
import { fetchNikeProduct } from "@/shopify/restock/parseNikeProduct";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { resolveGtinFromLocalSources } from "@/shopify/restock/scanRestockOrchestrator";
import type { CatalogCandidate } from "@/lib/warehouse/types";
import { marketCatalogReader } from "@/lib/warehouseMarketSource";

/**
 * Live identification of a GTIN the warehouse tables do not know (scan → "which variant is this box?").
 * Same cascade as the restock page's scan, read-only, cheapest tier first, each tier isolated so a missing
 * key or a slow third party only skips that tier:
 *
 *   1. wider local tables (VariantMapping, STX/partner catalogs) — database, milliseconds;
 *   2. every other table of ours with a barcode (StockX purchases, order book, Galaxus / Decathlon orders, supplier
 *      orders, Aubonne, partners, price observations) — database, milliseconds;
 *   3. KickDB GTIN index (`/unified/gtin`) — shoes / streetwear barcode, exact size;
 *   4. Open Food Facts — free, food/drink cans & packs, durable front photo (no SerpAPI);
 *   5. shop barcode (Shopify variant carrying that GTIN);
 *   6. Google (SerpAPI) → name/brand/photo for anything else (toys, stickers, gear…); if a sneaker style code appears,
 *      KickDB resolves the size of THIS code; the shop pages Google names are opened (their product data carries the
 *      barcode, the size and the photo);
 *   7. Barcodes.gg — sneaker catalogue.
 *
 * 1–5 cost nothing and run at the same time; 6–7 (paid) run together only when 1–5 found no sized answer. The first
 * sized answer in that order wins. The whole search ends on a deadline the scan screen still waits for: what was
 * found by then is returned, never thrown away.
 *
 * KickDB "search by raw digits" is skipped: a barcode almost never matches a title/SKU and burned a call for nothing.
 * Answers are cached (positive 1 h, negative 1 min) and concurrent scans of one code share one lookup.
 */

/** Per-tier cap. Keep short so SerpAPI (last tier) still runs inside the overall live-lookup budget. */
const TIER_BUDGET_MS = 3_500;
const BRAND_PAGE_BUDGET_MS = 20_000;
/** Whole lookup. The scan screen waits longer (SCAN_TIMEOUT_MS), so the answer always reaches the operator. */
export const LOOKUP_DEADLINE_MS = 30_000;
/** Barcode index + the style's variant list (two calls). */
const KICKDB_BUDGET_MS = 9_000;
const HIT_TTL_MS = 60 * 60_000;
const MISS_TTL_MS = 60_000;
const MAX_CACHE = 500;

type LiveDeps = {
  localSources: typeof resolveGtinFromLocalSources;
  /** Raw Barcodes.gg answer for a code (null = not in their catalogue). Throws when not configured. */
  barcodesGg: (gtin: string) => Promise<any | null>;
  /** Open Food Facts product JSON, or null when the code is unknown there. */
  openFoodFacts: (gtin: string) => Promise<OpenFoodFactsProduct | null>;
  shopifyByGtin: typeof findShopifyVariantByGtin;
  kickdbSearch: typeof searchStockxProducts;
  /** Barcode index. Throws when the key is missing or the call fails. */
  kickdbByGtin: typeof searchUnifiedGtins;
  /** StockX catalogue on pckt.sh by barcode (STX_DATA_SOURCE=pckt): products in the KicksDB shape. */
  pcktByBarcode: typeof searchPcktProductsByBarcode;
  /** Which StockX data source is live ("pckt" replaces KickDB). */
  stxSource: () => "pckt" | "kickdb";
  brandPage: (gtin: string) => ReturnType<typeof findBrandPageByGtin> | null;
  nikePage: typeof fetchNikeProduct;
  /** Size of this barcode read from Shopify shops found in the search results (their public product JSON). */
  storeSize: typeof sizeFromShopifyStorePages;
  /** Main picture of a shop product (the operator checks the box against it). Null when none / unavailable. */
  shopImage: (productId: string) => Promise<string | null>;
  /** Every other table of ours that carries this barcode (orders, purchases, partners…). */
  ownData: (gtin: string) => Promise<CatalogCandidate[]>;
  /** HTML of a shop page named by Google. Null when the shop blocks the warehouse server. */
  shopHtml: (url: string) => Promise<string | null>;
  /** Google hits for a style code a GTIN page already named. */
  styleWeb: (styleCode: string) => Promise<SearchResult[]>;
};

type OpenFoodFactsProduct = {
  product_name?: string;
  product_name_en?: string;
  product_name_fr?: string;
  product_name_de?: string;
  brands?: string;
  quantity?: string;
  image_front_url?: string;
  image_url?: string;
};

/**
 * A publishable key (`pk_…`) is refused unless the call names an allowed website.
 * The warehouse scan runs on the server, so the browser Origin never arrives on its own.
 */
function barcodesGgSiteHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (!token.startsWith("pk_")) return headers;
  const origin =
    process.env.BARCODES_GG_ORIGIN?.trim() ||
    (process.env.LOCAL_STATION === "1" ? `http://localhost:${process.env.PORT || "3112"}` : "https://solution.resell-lausanne.ch");
  headers.Origin = origin;
  headers.Referer = origin.endsWith("/") ? origin : `${origin}/`;
  return headers;
}

/** Free food/drink barcode DB (cans, snacks…). User-Agent required by their API etiquette. */
async function openFoodFactsLookup(gtin: string): Promise<OpenFoodFactsProduct | null> {
  const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(gtin)}.json`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "ResellLausanneWarehouse/1.0 (contact@resell-lausanne.ch)",
    },
    signal: AbortSignal.timeout(TIER_BUDGET_MS - 500),
  });
  // 404 / not-in-catalogue is a normal miss for non-food GTINs — never burn the tier as an error.
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Open Food Facts HTTP ${res.status}`);
  const data = (await res.json()) as { status?: number; product?: OpenFoodFactsProduct };
  if (data.status !== 1 || !data.product) return null;
  return data.product;
}

/** https://barcodes.gg/guide/docs/api-instructions/lookup-barcode/ : not found is HTTP 200 with `error: true`. */
async function barcodesGgLookup(gtin: string): Promise<any | null> {
  const token = process.env.BARCODES_GG_API_KEY?.trim();
  if (!token) throw new Error("BARCODES_GG_API_KEY missing");
  const res = await fetch(`https://barcodes.gg/api/v2/barcode/lookup/${encodeURIComponent(gtin)}?fields=*`, {
    headers: barcodesGgSiteHeaders(token),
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

/** Own tables first; a warehouse on its own database then reads the main catalogue (read only) for the exact EU/US size. */
async function localThenMarketCatalog(gtin: string) {
  let local: Awaited<ReturnType<typeof resolveGtinFromLocalSources>> = null;
  try {
    local = await resolveGtinFromLocalSources(gtin);
  } catch (error) {
    console.warn("[WAREHOUSE][GTIN-LOOKUP] local sources failed", error instanceof Error ? error.message : String(error));
  }
  if (local && (local.sizeEu || local.sizeUs)) return local;
  const catalog = marketCatalogReader();
  if (!catalog) return local;
  try {
    return (await catalog(gtin)) ?? local;
  } catch (error) {
    console.warn("[WAREHOUSE][GTIN-LOOKUP] catalogue read failed", error instanceof Error ? error.message : String(error));
    return local;
  }
}

const defaultDeps: LiveDeps = {
  localSources: localThenMarketCatalog,
  barcodesGg: barcodesGgLookup,
  openFoodFacts: openFoodFactsLookup,
  shopifyByGtin: findShopifyVariantByGtin,
  kickdbSearch: searchStockxProducts,
  kickdbByGtin: searchUnifiedGtins,
  pcktByBarcode: searchPcktProductsByBarcode,
  stxSource: stxDataSource,
  brandPage: (gtin) => {
    const key = process.env.SERPAPI_KEY?.trim();
    return key ? findBrandPageByGtin(gtin, serpApiSearch(key), { resolveOfficialPage: false }) : null;
  },
  nikePage: fetchNikeProduct,
  storeSize: sizeFromShopifyStorePages,
  shopImage: shopProductImage,
  ownData: (gtin) => ownDataByGtin(gtin),
  shopHtml: fetchShopHtml,
  styleWeb: async (styleCode) => {
    const key = process.env.SERPAPI_KEY?.trim();
    if (!key) return [];
    return serpApiSearch(key)(`"${styleCode}"`);
  },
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

// The pair is shelved and sold in EU: when the catalogue gives the EU size of this barcode, that is the label.
const sizeFields = (sizeUs: string | null, sizeEu: string | null) => ({
  sizeSystem: sizeEu ? "EU" : sizeUs ? "US" : null,
  sizeLabel: sizeEu
    ? (/^EU\b/i.test(sizeEu) ? sizeEu : `EU ${sizeEu}`)
    : sizeUs
      ? (/^US\b/i.test(sizeUs) ? sizeUs : `US ${sizeUs}`)
      : null,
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

async function tierOwnData(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  return d.ownData(gtin);
}

async function tierOpenFoodFacts(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const product = await d.openFoodFacts(gtin);
  if (!product) return [];
  const name =
    pickString(product.product_name, product.product_name_fr, product.product_name_en, product.product_name_de) ?? null;
  if (!name) return [];
  const brand = pickString(product.brands?.split(",")[0]?.trim() ?? null);
  const qty = pickString(product.quantity);
  const imageUrl = pickString(product.image_front_url, product.image_url);
  return [
    {
      ...base(gtin, "ONLINE"),
      brand,
      name: qty && !name.toLowerCase().includes(qty.toLowerCase()) ? `${name} ${qty}` : name,
      imageUrl,
      sizeLabel: qty ?? "Unique",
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
  const namedSize = Array.isArray(product.product_sizes) ? label(product.product_sizes.find((s: unknown) => label(s))) : null;
  // A barcode hit is the product even when it is not a shoe (socks, laces, a game): no EU/US size required.
  if (!sizeUs && !sizeEu) {
    return [
      {
        ...base(gtin, "ONLINE"),
        brand: pickString(product.product_brand),
        name,
        styleCode: pickString(product.product_style_code),
        colorway: pickString(product.product_colorway),
        imageUrl: pickString(product.product_image),
        sizeLabel: namedSize,
      },
    ];
  }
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

/**
 * Shop SKUs are « <style>-<size> » (« 1168717-SPHL-38 », « KJ3431-40 2/3 ») or an internal id (« 24c5d47d-…-36 »):
 * the brand's style code is the part before the size, and an internal id is no style code at all.
 */
export function styleFromShopSku(sku: string | null | undefined): string | null {
  const raw = String(sku ?? "").trim();
  if (!raw || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(raw)) return null;
  const style = raw.replace(/-(?:EU\s*)?\d{1,2}(?:[.,]\d)?(?:\s*[123]\/[23])?[CYW]?$/i, "").trim();
  return style.length >= 4 ? style : null;
}

async function tierShop(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const { match } = await d.shopifyByGtin(gtin);
  if (!match) return [];
  const name = match.productTitle ?? match.sku;
  const size = match.variantTitle?.trim();
  if (!name || !size) return [];
  const isDefault = /^default title$/i.test(size);
  // The picture is a courtesy: a failure or a slow answer never costs the identification.
  const imageUrl = await withBudget(d.shopImage(match.productId), 3_000).catch(() => null);
  return [
    {
      ...base(gtin, "ONLINE"),
      name,
      styleCode: styleFromShopSku(match.sku),
      imageUrl,
      // The shop catalog titles its shoe variants with the EU size; single-variant items use "Default Title".
      ...(isDefault ? { sizeLabel: "Unique" } : sizeFields(null, size)),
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
        kickdbVariantId: pickString(variant.id, variant.uuid),
      });
    }
  }
  return out;
}

/**
 * Style known (Google) but this barcode not on any KickDB variant: offer every sized variant so the
 * operator picks the pointure. The scanned GTIN is kept on every candidate (alias at confirm).
 */
function candidatesFromKickdbStyle(gtin: string, products: any[], styleCode?: string | null): CatalogCandidate[] {
  const want = String(styleCode ?? "").replace(/[\s-]/g, "").toUpperCase();
  // Prefer the product whose SKU is exactly the style Google named (avoids 40 sizes from near-matches).
  const ordered = want
    ? [
        ...products.filter((p) => String(pickString(p.sku, p.style_id, p.styleId) ?? "").replace(/[\s-]/g, "").toUpperCase() === want),
        ...products,
      ]
    : products;
  const seen = new Set<string>();
  const out: CatalogCandidate[] = [];
  for (const product of ordered) {
    const sku = String(pickString(product.sku, product.style_id, product.styleId) ?? "").replace(/[\s-]/g, "").toUpperCase();
    if (want && sku && sku !== want) continue;
    const variants: any[] = Array.isArray(product?.variants) ? product.variants : [];
    for (const variant of variants) {
      const { sizeEu, sizeUs } = pickPersistedKickdbSizes(variant);
      if (!sizeEu && !sizeUs) continue;
      const key = sizeUs ? `us:${sizeUs}` : `eu:${sizeEu}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...base(gtin, "KICKDB"),
        brand: extractBrand(product),
        name: pickString(product.title, product.name) ?? pickString(product.sku, product.slug) ?? "",
        styleCode: pickString(product.sku, product.style_id, product.styleId),
        colorway: pickString(product.colorway, product.color),
        imageUrl: extractImageUrl(product),
        ...sizeFields(sizeUs, sizeEu),
        kickdbVariantId: pickString(variant.id, variant.uuid),
      });
      if (out.length >= 24) return out;
    }
    if (out.length) return out; // first exact-style product is enough
  }
  return out;
}

function unifiedSize(raw: string | null): Pick<CatalogCandidate, "sizeSystem" | "sizeLabel" | "sizeEu" | "sizeUs"> {
  if (!raw) return { sizeSystem: null, sizeLabel: null, sizeEu: null, sizeUs: null };
  const us = /^US\s+(.+)$/i.exec(raw);
  if (us) return { sizeSystem: "US", sizeLabel: `US ${us[1]}`, sizeEu: null, sizeUs: us[1] };
  const eu = /^EU\s+(.+)$/i.exec(raw);
  if (eu) return { sizeSystem: "EU", sizeLabel: `EU ${eu[1]}`, sizeEu: eu[1], sizeUs: null };
  // StockX returns a bare number ("10.5") for a US size.
  if (/^\d{1,2}(?:[.,]\d)?[CYW]?$/.test(raw)) return { sizeSystem: "US", sizeLabel: `US ${raw}`, sizeEu: null, sizeUs: raw };
  return { sizeSystem: null, sizeLabel: raw, sizeEu: null, sizeUs: null };
}

function candidateFromUnified(gtin: string, row: UnifiedGtinHit): CatalogCandidate | null {
  const name = pickString(row.name);
  if (!name) return null;
  return {
    ...base(gtin, "KICKDB"),
    brand: pickString(row.brand),
    name,
    styleCode: pickString(row.sku),
    imageUrl: pickString(row.image),
    ...unifiedSize(pickString(row.size)),
    kickdbVariantId: pickString(row.variant_id),
  };
}

/** Exact barcode on StockX. One call, then the UPC/EAN twin only if the first is empty (the index is 1 req/s). */
async function tierKickdbGtin(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const codes = [gtin];
  const twin = gtin.length === 12 ? `0${gtin}` : gtin.length === 13 && gtin.startsWith("0") ? gtin.slice(1) : null;
  if (twin) codes.push(twin);
  if (d.stxSource() === "pckt") {
    // pckt.sh (KickDB's successor): the variant whose barcode is this code, with StockX's own EU / UK / US sizes.
    for (const code of codes) {
      const exact = candidatesFromKickdbProducts(gtin, await d.pcktByBarcode(code));
      if (exact.length) return exact;
    }
    return [];
  }
  for (const code of codes) {
    const rows = await d.kickdbByGtin(code);
    const hits = rows.map((row) => candidateFromUnified(gtin, row)).filter((c): c is CatalogCandidate => c !== null);
    if (!hits.length) continue;
    // The barcode index gives one size as the seller wrote it ("8", a US number). The style's variant list
    // carries the exact EU and US size of THIS barcode: read it rather than convert anything.
    if (hits.some((h) => !h.sizeEu)) {
      const sku = hits.find((h) => h.styleCode)?.styleCode;
      if (sku) {
        try {
          const res = await d.kickdbSearch(sku, { includeVariants: true });
          const exact = candidatesFromKickdbProducts(gtin, (res?.data ?? []).slice(0, 8));
          if (exact.length) return exact;
        } catch {
          // The index answer stands (size as given, never converted).
        }
      }
    }
    return hits;
  }
  return [];
}

async function tierKickdbRaw(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const res = await d.kickdbSearch(gtin, { includeVariants: true });
  return candidatesFromKickdbProducts(gtin, res?.data ?? []);
}

async function tierBrandPage(gtin: string, d: LiveDeps): Promise<CatalogCandidate[]> {
  const pending = d.brandPage(gtin);
  if (!pending) throw new Error("SERPAPI_KEY missing");
  const found = await pending;
  if (found.ok && found.styleCode) {
    // Style code → KickDB (full variants) → the size whose barcode is this code.
    try {
      const res = await d.kickdbSearch(found.styleCode, { includeVariants: true });
      const products = (res?.data ?? []).slice(0, 8);
      const hits = candidatesFromKickdbProducts(gtin, products);
      if (hits.length) return hits;
      // Barcode absent from KickDB (common on women's / regional UPCs): still offer every size of that style.
      const byStyle = candidatesFromKickdbStyle(gtin, products, found.styleCode);
      if (byStyle.length) return byStyle;
    } catch {
      // KickDB unavailable / unknown style: the brand page or search results below may still answer.
    }

    if (found.brand === "nike" && found.url) {
      try {
        const page = await withBudget(d.nikePage(found.url), 4_000);
        const size = page.sizes.find((s) => gtinEquals(s.gtin, gtin));
        if (size) {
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
      } catch {
        // Nike 404 / 403 / timeout: never lose the Google search results already fetched.
      }
    }
  }
  // Google named a shop, or only a style. Open the pages: their product data carries this barcode, the size and the photo.
  const fromPage = await candidateFromShopPages(gtin, found.results ?? [], found.styleCode, d).catch(() => null);
  if (fromPage) return [fromPage];

  // KickDB and the Nike size chart missed. A page that contains the barcode still names the thing.
  const web = productFromGtinSearch(gtin, found.results ?? []);
  if (!web) return [];
  // The page that names the product by its barcode also knows the size of that barcode: a shop's own product data first.
  if (!web.sizeEu && !web.sizeUs) {
    const store = await withBudget(d.storeSize(gtin, found.results ?? []), 6_000).catch(() => null);
    if (store) Object.assign(web, { sizeLabel: store.sizeLabel, sizeEu: store.sizeEu, sizeUs: store.sizeUs });
  }
  // A shoe, a garment or a sock never gets "Unique": no size found → null, the next source is asked and the operator types it last.
  // Toys / accessories have no pointure: there the warehouse still needs a label ("Unique").
  const sized =
    web.sizeEu || web.sizeUs
      ? sizeFields(web.sizeUs, web.sizeEu)
      : web.sizeLabel?.trim()
        ? { sizeSystem: null, sizeLabel: web.sizeLabel.trim(), sizeEu: null, sizeUs: null }
        : needsSize(web.name, web.brand)
          ? { sizeSystem: null, sizeLabel: null, sizeEu: null, sizeUs: null }
          : { sizeSystem: null, sizeLabel: "Unique", sizeEu: null, sizeUs: null };
  return [
    {
      ...base(gtin, "ONLINE"),
      brand: web.brand,
      name: cleanRetailName(web.name, web.brand, null),
      styleCode: web.styleCode ?? found.styleCode,
      imageUrl: web.imageUrl,
      ...sized,
    },
  ];
}

function candidateFromPageVariant(gtin: string, hit: NonNullable<ReturnType<typeof variantForGtin>>): CatalogCandidate {
  return {
    ...base(gtin, "ONLINE"),
    origin: "Boutique en ligne",
    brand: hit.brand,
    name: hit.name,
    styleCode: hit.styleCode,
    colorway: hit.colorway,
    imageUrl: hit.imageUrl,
    sizeLabel: hit.sizeLabel?.trim() || (needsSize(hit.name, hit.brand) ? null : "Unique"),
  };
}

/** The shop pages of the GTIN search (and of the style it named), opened at the same time; the first in Google's order that lists this barcode wins. */
async function candidateFromShopPages(gtin: string, results: SearchResult[], styleCode: string | null, d: LiveDeps): Promise<CatalogCandidate | null> {
  const links = productLinks(results);
  if (styleCode) {
    try {
      for (const link of productLinks(await withBudget(d.styleWeb(styleCode), 5_000))) {
        if (!links.includes(link)) links.push(link);
      }
    } catch {
      // Style search is extra: the GTIN pages already collected still get opened.
    }
  }
  const pages = await Promise.all(links.slice(0, 6).map((link) => d.shopHtml(link).catch(() => null)));
  for (const html of pages) {
    if (!html) continue;
    const hit = variantForGtin(html, gtin);
    if (hit?.name) return candidateFromPageVariant(gtin, hit);
  }
  return null;
}

/** Garments whose name kindOf leaves as « other » when no letter size is given. */
const GARMENT = /\b(leggings?|bras?|brassi[eè]re|dress|robe|skirt|jupe|jogger|joggers|sweatpants?|sweatshirts?|crewneck|tank top|jersey|maillot|coat|manteau|boxers?|briefs?)\b/i;

/** Sold in several sizes (shoes, garments, socks): without a size the answer is unfinished. A sizeless game, bag or cap is complete. */
export function needsSize(name: string | null | undefined, brand: string | null | undefined): boolean {
  if (/\b(bag|sac|backpack|rucksack|caps?|casquettes?|bonnets?|beanies?|hats?|m[üu]tzen?|gloves?|gants?|ball|ballon|bottle|gourde|keychain|porte-cl[ée]s)\b/i.test(name ?? "")) return false;
  const kind = kindOf({ name: name ?? "", brand: brand ?? null, sizeLabel: null });
  return kind === "shoes" || kind === "socks" || kind === "apparel" || (kind === "other" && GARMENT.test(name ?? "") && !/\b(lego|puzzle|toys?|jouets?|plush|peluche|figures?|figurine)\b/i.test(name ?? ""));
}

const lacksSize = (rows: CatalogCandidate[]) =>
  rows.length > 0 && rows.every((c) => !c.sizeEu && !c.sizeUs && !c.sizeLabel && needsSize(c.name, c.brand));

type Tier = [label: string, run: (g: string, deps: LiveDeps) => Promise<CatalogCandidate[]>, online: boolean, budgetMs: number];

/** Badge shown to the operator when a tier does not name its own origin. */
const TIER_ORIGIN: Record<string, string> = {
  "open-food-facts": "Open Food Facts",
  shop: "Boutique Shopify",
  "brand-page": "Google",
  "barcodes-gg": "Barcodes.gg",
};

/**
 * Tiers by priority, in three waves (our database, free sources, paid sources); the first sized answer wins. Exported for tests (injectable deps).
 * Throws when no online tier could answer at all (no key, no network): the caller reports "lookup failed",
 * which is not the same as "searched, nothing found", and a failure is never cached.
 */
export async function lookupGtinOnline(gtin: string, deps: Partial<LiveDeps> = {}, opts: { deadlineMs?: number } = {}): Promise<CatalogCandidate[]> {
  const d: LiveDeps = { ...defaultDeps, ...deps };
  const deadline = Date.now() + (opts.deadlineMs ?? LOOKUP_DEADLINE_MS);
  let answered = 0;
  // Our own database first (milliseconds, no quota spent when it knows the box).
  const ours: Tier[] = [
    ["local", tierLocal, false, TIER_BUDGET_MS],
    ["own-data", tierOwnData, false, TIER_BUDGET_MS],
  ];
  // Then the free sources, all at once. No KickDB-raw-by-digits (never hits, burns quota).
  const free: Tier[] = [
    ["stockx-gtin", tierKickdbGtin, true, KICKDB_BUDGET_MS],
    ["open-food-facts", tierOpenFoodFacts, true, TIER_BUDGET_MS],
    ["shop", tierShop, true, TIER_BUDGET_MS],
  ];
  // Paid sources, together, only when the free ones gave no sized answer.
  const paid: Tier[] = [
    ["brand-page", tierBrandPage, true, BRAND_PAGE_BUDGET_MS],
    ["barcodes-gg", tierBarcodesGg, true, TIER_BUDGET_MS],
  ];
  // A shoe identified without its size is kept aside: a later source may know the size of this exact barcode.
  let sizeless: CatalogCandidate[] | null = null;

  const runGroup = async (group: Tier[]): Promise<CatalogCandidate[] | null> => {
    const started = group.map(([label, tier, online, budget]) => ({
      label,
      online,
      result: withBudget(tier(gtin, d), Math.max(0, Math.min(budget, deadline - Date.now()))).then(
        (rows) => ({ ok: true as const, rows }),
        (error: unknown) => ({ ok: false as const, error })
      ),
    }));
    for (const { label, online, result } of started) {
      const r = await result;
      if (!r.ok) {
        // One tier failing (missing key, rate limit, timeout) never blocks the others.
        console.warn("[WAREHOUSE][GTIN-LOOKUP] tier failed", { tier: label, error: r.error instanceof Error ? r.error.message : String(r.error) });
        continue;
      }
      if (online) answered++;
      const rows = r.rows.map((c) => (c.origin || !TIER_ORIGIN[label] ? c : { ...c, origin: TIER_ORIGIN[label] }));
      // Our order tables often lose the size (and the brand that tells a shoe): such a row is kept aside like a
      // sizeless shoe, and the next sources still search for the size of this exact barcode.
      if (rows.length && (lacksSize(rows) || (label === "own-data" && rows.every((c) => !c.sizeLabel)))) {
        sizeless ??= rows;
        continue;
      }
      if (rows.length) return rows;
    }
    return null;
  };

  for (const group of [ours, free, paid]) {
    if (Date.now() >= deadline) break;
    const found = await runGroup(group);
    if (found) return found;
  }
  if (sizeless) return sizeless;
  if (answered === 0) throw new Error("no online source answered");
  return [];
}

const cache = new Map<string, { at: number; ttl: number; value: CatalogCandidate[] }>();
const inflight = new Map<string, Promise<CatalogCandidate[]>>();

/** Cached + de-duplicated lookup, plugged into the warehouse by the API route. */
/**
 * Style code typed by hand ("HQ 8716", "HQ8716") → KickDB → one candidate per size, so the operator picks the size.
 * The variant's own GTIN (often 191…) is the candidate code; the barcode on the box is stored separately.
 */
export async function lookupStyleOnline(query: string): Promise<CatalogCandidate[]> {
  const trimmed = query.trim();
  const compact = trimmed.replace(/[\s-]+/g, "").toUpperCase();
  if (compact.length < 3) return [];
  if (/^\d{8,14}$/.test(compact)) {
    const rows = await searchUnifiedGtins(compact);
    return rows.map((row) => candidateFromUnified(compact, row)).filter((c): c is CatalogCandidate => c !== null).slice(0, 20);
  }
  const styleLike = /^[A-Z0-9]{5,16}$/.test(compact) && /[A-Z]/.test(compact) && /\d/.test(compact);
  let res: Awaited<ReturnType<typeof searchStockxProducts>> | null = null;
  try {
    res = await searchStockxProducts(styleLike ? compact : trimmed, { includeVariants: true });
  } catch {
    res = null;
  }
  if (styleLike && !(res?.data ?? []).length) {
    // Not on StockX (apparel, team wear…): the shop pages Google gives for that style list every size and its barcode.
    // Keep the dash: shops and Google index HV8291-100, not HV8291100.
    const web = await candidatesFromStylePages(trimmed.replace(/\s+/g, "").toUpperCase());
    if (web.length) return web;
  }
  const out: CatalogCandidate[] = [];
  for (const product of (res?.data ?? []).slice(0, 4)) {
    const raw = product as { sku?: string; style_id?: string; styleId?: string; title?: string; name?: string; colorway?: string; color?: string; variants?: unknown[] };
    const styleCode = pickString(raw.sku, raw.style_id, raw.styleId) ?? compact;
    const styleCompact = styleCode.replace(/[\s-]/g, "").toUpperCase();
    if (styleLike && !styleCompact.includes(compact) && !compact.includes(styleCompact)) continue;
    const variants: any[] = Array.isArray(product?.variants) ? product.variants : [];
    const title = pickString(raw.title, raw.name) ?? styleCode;
    if (variants.length === 0 && !styleLike) {
      out.push({ ...base("", "KICKDB"), brand: extractBrand(product), name: title, styleCode, colorway: pickString(raw.colorway, raw.color), imageUrl: extractImageUrl(product), sizeLabel: "Unique" });
      continue;
    }
    for (const variant of variants) {
      const { sizeEu, sizeUs } = pickPersistedKickdbSizes(variant);
      const rawSize = pickString(variant.size, variant.size_us, variant.size_eu);
      if (!sizeEu && !sizeUs && styleLike) continue;
      const gtins = kickdbVariantGtins(variant);
      out.push({
        ...base(gtins[0] ?? "", "KICKDB"),
        brand: extractBrand(product),
        name: title,
        styleCode,
        colorway: pickString(raw.colorway, raw.color),
        imageUrl: extractImageUrl(product),
        ...(sizeEu || sizeUs ? sizeFields(sizeUs, sizeEu) : { sizeSystem: null, sizeLabel: rawSize ?? "Unique", sizeEu: null, sizeUs: null }),
        kickdbVariantId: pickString(variant.id, variant.uuid) ?? null,
        altGtins: gtins.slice(1),
      });
      if (out.length >= 80) return out;
    }
  }
  return out;
}

/** Style search on the shop pages Google returns for that style: every size barcode they publish. */
async function candidatesFromStylePages(styleCode: string): Promise<CatalogCandidate[]> {
  let results: SearchResult[] = [];
  try {
    results = await withBudget(defaultDeps.styleWeb(styleCode), 6_000);
  } catch {
    return [];
  }
  const want = styleCode.replace(/[\s-]/g, "");
  const pages = await Promise.all(productLinks(results).map((link) => fetchShopHtml(link).catch(() => null)));
  const out: CatalogCandidate[] = [];
  const seen = new Set<string>();
  for (const html of pages) {
    if (!html) continue;
    for (const hit of variantsFromProductHtml(html)) {
      if (hit.styleCode && hit.styleCode.replace(/[\s-]/g, "") !== want) continue;
      if (!hit.sizeLabel || seen.has(hit.gtin.replace(/^0+/, ""))) continue;
      seen.add(hit.gtin.replace(/^0+/, ""));
      out.push(candidateFromPageVariant(hit.gtin, hit));
      if (out.length >= 40) return out;
    }
    if (out.length) return out;
  }
  return out;
}

/**
 * Manual search of the identify panel, everywhere: our own tables (what we bought, sold, ordered, saw) and the
 * StockX catalogue / Google style pages, at the same time. One source failing never empties the other.
 */
export async function lookupStyleEverywhere(query: string): Promise<CatalogCandidate[]> {
  const [own, online] = await Promise.all([
    ownDataByText(query).catch(() => [] as CatalogCandidate[]),
    withBudget(lookupStyleOnline(query), 16_000).catch((error) => {
      console.warn("[WAREHOUSE][STYLE-LOOKUP] online failed", error instanceof Error ? error.message : String(error));
      return [] as CatalogCandidate[];
    }),
  ]);
  const seen = new Set(online.map((c) => (c.gtin ?? "").replace(/^0+/, "")).filter(Boolean));
  return [...online, ...own.filter((c) => !seen.has((c.gtin ?? "").replace(/^0+/, "")))];
}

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
