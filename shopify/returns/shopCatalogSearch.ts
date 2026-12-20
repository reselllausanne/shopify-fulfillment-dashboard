/**
 * Live search of the public shop, same engine as the storefront search bar.
 * Used by the returns portal so a customer can pick another pair to exchange.
 */

const SHOP_ORIGIN = "https://www.resell-lausanne.ch";

export type ShopCatalogVariant = {
  variantId: string;
  sku: string | null;
  title: string | null;
  optionLabel: string | null;
  unitPrice: number | null;
  available: boolean;
};

export type ShopCatalogProduct = {
  productId: string;
  handle: string;
  title: string;
  imageUrl: string | null;
  price: number | null;
  variants: ShopCatalogVariant[];
};

type SuggestProduct = {
  title?: string;
  handle?: string;
  price?: string | number;
  image?: string;
  featured_image?: { url?: string } | string | null;
};

type ProductJs = {
  id?: number;
  title?: string;
  handle?: string;
  featured_image?: string | null;
  variants?: Array<{
    id?: number;
    sku?: string | null;
    title?: string | null;
    option1?: string | null;
    price?: number | string | null;
    available?: boolean;
  }>;
};

function imageOf(product: SuggestProduct): string | null {
  const featured = product.featured_image;
  if (typeof featured === "string" && featured) return featured;
  if (featured && typeof featured === "object" && featured.url) return featured.url;
  return product.image || null;
}

function moneyFromCents(raw: number | string | null | undefined): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Number((n / 100).toFixed(2));
}

async function fetchJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  return (await res.json().catch(() => null)) as T | null;
}

export async function searchShopCatalog(query: string, limit = 8): Promise<ShopCatalogProduct[]> {
  const q = String(query ?? "").trim().slice(0, 80);
  if (q.length < 2) return [];

  const suggestUrl =
    `${SHOP_ORIGIN}/search/suggest.json?q=${encodeURIComponent(q)}` +
    `&resources[type]=product&resources[limit]=${Math.min(Math.max(limit, 1), 10)}`;
  const suggest = await fetchJson<{ resources?: { results?: { products?: SuggestProduct[] } } }>(suggestUrl);
  const hits = (suggest?.resources?.results?.products ?? []).filter((p) => p.handle);

  const products = await Promise.all(
    hits.slice(0, limit).map(async (hit) => {
      const handle = String(hit.handle);
      const detail = await fetchJson<ProductJs>(`${SHOP_ORIGIN}/products/${encodeURIComponent(handle)}.js`);
      if (!detail?.id) return null;
      const variants: ShopCatalogVariant[] = (detail.variants ?? [])
        .filter((v) => v.id && v.available)
        .map((v) => ({
          variantId: `gid://shopify/ProductVariant/${v.id}`,
          sku: v.sku ?? null,
          title: v.title ?? null,
          optionLabel: v.option1 || v.title || null,
          unitPrice: moneyFromCents(v.price),
          available: true,
        }));
      if (variants.length === 0) return null;
      const image =
        (typeof detail.featured_image === "string" && detail.featured_image) || imageOf(hit);
      const priceRaw = Number(hit.price);
      return {
        productId: `gid://shopify/Product/${detail.id}`,
        handle,
        title: detail.title || hit.title || handle,
        imageUrl: image,
        price: Number.isFinite(priceRaw) ? priceRaw : variants[0]?.unitPrice ?? null,
        variants,
      } satisfies ShopCatalogProduct;
    })
  );

  return products.filter((p): p is ShopCatalogProduct => p != null);
}
