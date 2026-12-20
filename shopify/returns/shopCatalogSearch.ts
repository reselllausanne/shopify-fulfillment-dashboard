/**
 * Live view of the public shop for the returns portal, so a customer can pick another pair to exchange.
 *
 * One source, one cache: the public products.json (same catalogue the storefront lists). We page through it once,
 * build an in-memory index (title, image, price, sizes, availability) and keep it ~2 min. Everything else is local:
 * - browseShopCatalog(): the available catalogue to propose pairs before the customer types;
 * - searchShopCatalog(q): instant title match, no network per keystroke;
 * - fetchShopProductVariants(handle): the sizes of one product, straight from the index.
 *
 * Why not products/<handle>.js or search/suggest.json: the shop rate-limits those per connection (HTTP 429), and a
 * long-lived server hitting them on every keystroke / card throttles itself. products.json is one cached read.
 * Stock can move, but the real availability and price are re-checked server-side when the exchange is previewed or
 * opened; a couple of minutes stale in the picker is fine.
 */

const SHOP_ORIGIN = "https://www.resell-lausanne.ch";
const PAGE_SIZE = 250;
const MAX_PAGES = 8; // up to ~2000 products
const CACHE_TTL_MS = 120_000;

export type ShopCatalogVariant = {
  variantId: string;
  sku: string | null;
  title: string | null;
  optionLabel: string | null;
  unitPrice: number | null;
  available: boolean;
};

/** A product card in the search / browse list (sizes travel with it but the list UI ignores them until opened). */
export type ShopCatalogProduct = {
  productId: string;
  handle: string;
  title: string;
  imageUrl: string | null;
  price: number | null;
};

type IndexedProduct = ShopCatalogProduct & {
  titleLower: string;
  variants: ShopCatalogVariant[];
};

type ProductsJson = {
  products?: Array<{
    id?: number;
    title?: string;
    handle?: string;
    images?: Array<{ src?: string }>;
    variants?: Array<{
      id?: number;
      title?: string | null;
      option1?: string | null;
      sku?: string | null;
      price?: string | number | null;
      available?: boolean;
    }>;
  }>;
};

/** Major units already (e.g. "134.00" → 134). products.json gives prices as major-unit strings. */
function moneyMajor(raw: number | string | null | undefined): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number(n.toFixed(2));
}

const globalForCatalog = globalThis as typeof globalThis & {
  __shopCatalogIndex?: { at: number; products: IndexedProduct[] } | null;
  __shopCatalogInflight?: Promise<IndexedProduct[]> | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** null = request failed (throttle/network): caller should retry, not treat as end of catalogue. [] = genuine end. */
async function fetchPageOnce(page: number): Promise<NonNullable<ProductsJson["products"]> | null> {
  try {
    const res = await fetch(`${SHOP_ORIGIN}/products.json?limit=${PAGE_SIZE}&page=${page}`, {
      headers: {
        Accept: "application/json",
        "Accept-Language": "fr-CH,fr;q=0.9",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
      },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (res.status === 429 || !res.ok) return null;
    const data = (await res.json().catch(() => null)) as ProductsJson | null;
    return data?.products ?? [];
  } catch {
    return null;
  }
}

function indexProducts(raw: NonNullable<ProductsJson["products"]>): IndexedProduct[] {
  const out: IndexedProduct[] = [];
  for (const p of raw) {
    if (!p.handle || !p.id) continue;
    const variants: ShopCatalogVariant[] = (p.variants ?? [])
      .filter((v) => v.id && v.available)
      .map((v) => ({
        variantId: `gid://shopify/ProductVariant/${v.id}`,
        sku: v.sku ?? null,
        title: v.title ?? null,
        optionLabel: v.option1 || v.title || null,
        unitPrice: moneyMajor(v.price),
        available: true,
      }));
    if (variants.length === 0) continue; // nothing buyable → not an exchange option
    const prices = variants.map((v) => v.unitPrice).filter((n): n is number => n != null);
    const title = p.title || p.handle;
    out.push({
      productId: `gid://shopify/Product/${p.id}`,
      handle: p.handle,
      title,
      titleLower: title.toLowerCase(),
      imageUrl: p.images?.[0]?.src ?? null,
      price: prices.length ? Math.min(...prices) : null,
      variants,
    });
  }
  return out;
}

async function buildIndex(): Promise<IndexedProduct[]> {
  // Sequential, gentle pacing: the shop throttles bursts, so one page at a time with a short gap and a couple of
  // retries on a throttle. Runs once per cache refresh. A genuinely empty page ends the catalogue.
  const products: IndexedProduct[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let batch: NonNullable<ProductsJson["products"]> | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      batch = await fetchPageOnce(page);
      if (batch !== null) break;
      await sleep(500 * (attempt + 1));
    }
    if (batch === null) break; // still throttled after retries: keep what we have
    if (batch.length === 0) break; // end of catalogue
    products.push(...indexProducts(batch));
    if (batch.length < PAGE_SIZE) break; // last page
    await sleep(250);
  }
  return products;
}

async function getIndex(): Promise<IndexedProduct[]> {
  const now = Date.now();
  const cached = globalForCatalog.__shopCatalogIndex;
  if (cached && now - cached.at < CACHE_TTL_MS && cached.products.length) return cached.products;
  if (globalForCatalog.__shopCatalogInflight) return globalForCatalog.__shopCatalogInflight;

  const inflight = buildIndex()
    .then((products) => {
      // Keep the last good index if a refresh came back empty (shop hiccup / throttle).
      if (products.length) {
        globalForCatalog.__shopCatalogIndex = { at: Date.now(), products };
        return products;
      }
      return cached?.products ?? [];
    })
    .finally(() => {
      globalForCatalog.__shopCatalogInflight = null;
    });
  globalForCatalog.__shopCatalogInflight = inflight;
  return inflight;
}

function toCard(p: IndexedProduct): ShopCatalogProduct {
  return { productId: p.productId, handle: p.handle, title: p.title, imageUrl: p.imageUrl, price: p.price };
}

/** Instant title match over the cached index: every typed word must appear in the product title. */
export async function searchShopCatalog(query: string, limit = 24): Promise<ShopCatalogProduct[]> {
  const q = String(query ?? "").trim().toLowerCase().slice(0, 80);
  if (q.length < 1) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const index = await getIndex();
  const hits: ShopCatalogProduct[] = [];
  for (const p of index) {
    if (tokens.every((t) => p.titleLower.includes(t))) {
      hits.push(toCard(p));
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

/** The available catalogue, newest first, to propose pairs before the customer types. */
export async function browseShopCatalog(limit = 24): Promise<ShopCatalogProduct[]> {
  const index = await getIndex();
  return index.slice(0, Math.max(1, limit)).map(toCard);
}

/** Sizes of one product, available only, straight from the cached index (no extra network). */
export async function fetchShopProductVariants(handle: string): Promise<ShopCatalogVariant[]> {
  const clean = String(handle ?? "").trim();
  if (!clean) return [];
  const index = await getIndex();
  return index.find((p) => p.handle === clean)?.variants ?? [];
}
