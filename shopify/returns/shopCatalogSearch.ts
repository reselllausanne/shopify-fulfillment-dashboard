/**
 * Live view of the public shop for the returns portal, so a customer can pick another pair to exchange.
 *
 * - searchShopCatalog(q): the storefront's own predictive search (/search/suggest.json), so results and ranking are
 *   exactly what the customer gets in the shop search bar. The catalogue is ~20k products: indexing it locally is not
 *   an option. Cached per query, in-flight dedup, retry on throttle.
 * - browseShopCatalog(): newest available pairs (products.json page 1), cached, to propose pairs before typing.
 * - fetchShopProductVariants(handle): sizes of one product from the Admin API (authenticated, not throttled like the
 *   public products/<handle>.js), cached briefly.
 *
 * Stock can move: the real availability and price are re-checked server-side when the exchange is previewed/opened.
 */

import { shopifyGraphQL } from "@/lib/shopifyAdmin";

const SHOP_ORIGIN = "https://www.resell-lausanne.ch";
const SUGGEST_LIMIT = 10; // Shopify predictive search maximum
const BROWSE_PAGE_SIZE = 250;
const SEARCH_TTL_MS = 5 * 60_000;
const BROWSE_TTL_MS = 10 * 60_000;
const VARIANTS_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 500;

export type ShopCatalogVariant = {
  variantId: string;
  sku: string | null;
  title: string | null;
  optionLabel: string | null;
  unitPrice: number | null;
  available: boolean;
  barcode?: string | null;
};

export type ShopCatalogProduct = {
  productId: string;
  handle: string;
  title: string;
  imageUrl: string | null;
  price: number | null;
};

type CacheEntry<T> = { at: number; value: T };

const globalForCatalog = globalThis as typeof globalThis & {
  __shopCatalogCache?: Map<string, CacheEntry<unknown>>;
  __shopCatalogInflight?: Map<string, Promise<unknown>>;
};
const cache = (globalForCatalog.__shopCatalogCache ??= new Map());
const inflight = (globalForCatalog.__shopCatalogInflight ??= new Map());

/** Fresh hit, else one shared load; a failed load (null) falls back to the stale value instead of an empty list. */
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T | null>): Promise<T | null> {
  const hit = cache.get(key) as CacheEntry<T> | undefined;
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const pending = inflight.get(key) as Promise<T | null> | undefined;
  if (pending) return pending;
  const run = load()
    .then((value) => {
      if (value == null) return hit?.value ?? null;
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** null on failure (throttle/network) so the caller can keep a stale value. */
async function shopJson<T>(url: string): Promise<T | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "application/json",
          "Accept-Language": "fr-CH,fr;q=0.9",
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        },
        signal: AbortSignal.timeout(8000),
        cache: "no-store",
      });
      if (res.ok) return ((await res.json().catch(() => null)) as T | null) ?? null;
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      // network / timeout: retry
    }
    await sleep(400 * (attempt + 1));
  }
  return null;
}

function money(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number(n.toFixed(2));
}

const ALIASES: Record<string, string> = {
  af1: "air force 1",
  nb: "new balance",
  yzy: "yeezy",
};

/** What customers type → what the shop titles say: "aj5"/"jordan5" → "jordan 5", "af1" → "air force 1". */
export function normalizeCatalogQuery(query: string): string {
  return String(query ?? "")
    .toLowerCase()
    .trim()
    .slice(0, 80)
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      if (ALIASES[token]) return ALIASES[token];
      const aj = token.match(/^aj(\d{1,2})$/);
      if (aj) return `jordan ${aj[1]}`;
      const glued = token.match(/^([a-z]{3,})(\d+)$/);
      if (glued) return `${glued[1]} ${glued[2]}`;
      return token;
    })
    .join(" ");
}

type SuggestJson = {
  resources?: {
    results?: {
      products?: Array<{
        id?: number;
        handle?: string;
        title?: string;
        price?: string;
        price_min?: string;
        available?: boolean;
        image?: string | null;
        featured_image?: { url?: string | null } | null;
      }>;
    };
  };
};

function absoluteImage(url: string | null | undefined): string | null {
  const raw = String(url ?? "").trim();
  if (!raw) return null;
  return raw.startsWith("//") ? `https:${raw}` : raw;
}

/** The shop's own search: same results and ranking as the storefront search bar, available pairs only. */
export async function searchShopCatalog(query: string, limit = SUGGEST_LIMIT): Promise<ShopCatalogProduct[]> {
  const q = normalizeCatalogQuery(query);
  if (q.length < 2) return [];
  const params = new URLSearchParams({
    q,
    "resources[type]": "product",
    "resources[limit]": String(SUGGEST_LIMIT),
    "resources[options][unavailable_products]": "hide",
  });
  const products = await cached(`search:${q}`, SEARCH_TTL_MS, async () => {
    const data = await shopJson<SuggestJson>(`${SHOP_ORIGIN}/search/suggest.json?${params}`);
    const raw = data?.resources?.results?.products;
    if (!raw) return null;
    return raw
      .filter((p) => p.handle && p.id && p.available !== false)
      .map((p) => ({
        productId: `gid://shopify/Product/${p.id}`,
        handle: p.handle!,
        title: p.title || p.handle!,
        imageUrl: absoluteImage(p.featured_image?.url ?? p.image),
        price: money(p.price_min ?? p.price),
      }));
  });
  return (products ?? []).slice(0, Math.max(1, limit));
}

type ProductsJson = {
  products?: Array<{
    id?: number;
    title?: string;
    handle?: string;
    product_type?: string | null;
    images?: Array<{ src?: string }>;
    variants?: Array<{ price?: string | null; available?: boolean }>;
  }>;
};

const PAIR_TYPE_RE = /sneaker|shoe|chaussure|schuh|boot|slide/i;

/** Newest available pairs (shoes only, the shop also sells streetwear and collectibles), before the customer types. */
export async function browseShopCatalog(limit = 24): Promise<ShopCatalogProduct[]> {
  const products = await cached("browse:pairs", BROWSE_TTL_MS, async () => {
    const data = await shopJson<ProductsJson>(`${SHOP_ORIGIN}/products.json?limit=${BROWSE_PAGE_SIZE}&page=1`);
    if (!data?.products) return null;
    const out: ShopCatalogProduct[] = [];
    for (const p of data.products) {
      if (!p.handle || !p.id || !PAIR_TYPE_RE.test(p.product_type ?? "")) continue;
      const prices = (p.variants ?? [])
        .filter((v) => v.available)
        .map((v) => money(v.price))
        .filter((n): n is number => n != null);
      if (!prices.length) continue;
      out.push({
        productId: `gid://shopify/Product/${p.id}`,
        handle: p.handle,
        title: p.title || p.handle,
        imageUrl: p.images?.[0]?.src ?? null,
        price: Math.min(...prices),
      });
    }
    return out;
  });
  return (products ?? []).slice(0, Math.max(1, limit));
}

const PRODUCT_VARIANTS_BY_HANDLE = /* GraphQL */ `
  query ExchangeCatalogVariants($q: String!) {
    products(first: 1, query: $q) {
      nodes {
        handle
        status
        variants(first: 250) {
          nodes {
            id
            sku
            barcode
            title
            price
            availableForSale
            selectedOptions {
              name
              value
            }
          }
        }
      }
    }
  }
`;

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

/** Sizes of one product that can be sold right now. */
export async function fetchShopProductVariants(handle: string): Promise<ShopCatalogVariant[]> {
  const clean = String(handle ?? "").trim().toLowerCase();
  if (!HANDLE_RE.test(clean)) return [];
  const variants = await cached(`variants:${clean}`, VARIANTS_TTL_MS, async () => {
    const { data, errors } = await shopifyGraphQL<{
      products?: {
        nodes?: Array<{
          handle: string;
          status: string;
          variants?: {
            nodes?: Array<{
              id: string;
              sku: string | null;
              barcode?: string | null;
              title: string | null;
              price: string | null;
              availableForSale: boolean;
              selectedOptions?: Array<{ name?: string; value?: string }> | null;
            }>;
          };
        }>;
      };
    }>(PRODUCT_VARIANTS_BY_HANDLE, { q: `handle:${clean}` });
    if (errors?.length) return null;
    const product = (data?.products?.nodes ?? []).find((p) => p.handle === clean);
    if (!product || product.status !== "ACTIVE") return [];
    return (product.variants?.nodes ?? [])
      .filter((v) => v.id && v.availableForSale)
      .map((v) => ({
        variantId: v.id,
        sku: v.sku ?? null,
        barcode: v.barcode ?? null,
        title: v.title ?? null,
        optionLabel: v.selectedOptions?.[0]?.value || v.title || null,
        unitPrice: money(v.price),
        available: true,
      }));
  });
  return variants ?? [];
}

const SIZES_OF_VARIANT = /* GraphQL */ `
  query ReturnedArticleSizes($id: ID!) {
    productVariant(id: $id) {
      id
      product {
        title
        variants(first: 250) {
          nodes { id sku barcode title price availableForSale selectedOptions { name value } }
        }
      }
    }
  }
`;

/**
 * Every size of the article a customer bought, sold out ones included (`available: false`): the SAV sees that the size
 * he asks for exists but cannot be had. The size he has is left out. Empty when the article left the shop.
 */
export async function fetchSizesOfVariantProduct(variantId: string): Promise<{ title: string | null; variants: ShopCatalogVariant[] }> {
  if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(variantId)) return { title: null, variants: [] };
  const { data, errors } = await shopifyGraphQL<{
    productVariant?: {
      id: string;
      product?: { title: string; variants?: { nodes?: Array<{ id: string; sku: string | null; barcode?: string | null; title: string | null; price: string | null; availableForSale: boolean; selectedOptions?: Array<{ name?: string; value?: string }> | null }> } } | null;
    } | null;
  }>(SIZES_OF_VARIANT, { id: variantId });
  if (errors?.length) throw new Error(errors.map((e: { message?: string }) => e.message).join("; ") || "Shopify variant lookup failed");
  const product = data?.productVariant?.product;
  return {
    title: product?.title ?? null,
    variants: (product?.variants?.nodes ?? [])
      .filter((v) => v.id && v.id !== variantId)
      .map((v) => ({
        variantId: v.id,
        sku: v.sku ?? null,
        barcode: v.barcode ?? null,
        title: v.title ?? null,
        optionLabel: (v.selectedOptions ?? []).map((o) => o.value).filter(Boolean).join(" / ") || v.title || null,
        unitPrice: money(v.price),
        available: v.availableForSale,
      })),
  };
}
