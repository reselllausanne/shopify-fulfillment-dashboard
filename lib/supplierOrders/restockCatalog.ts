import { Prisma, type PrismaClient } from "@prisma/client";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { addStockxSizes, catalogSearchQuery, cleanGtin, squash, styleFromSku, type CatalogProduct, type CatalogSize, type StockxRow } from "./restockSizes";
import { SupplierOrderError } from "./status";

export type { CatalogProduct, CatalogSize } from "./restockSizes";

/**
 * Théo 26.12: restocking from the stock must also take sizes our warehouse never held or no longer holds, e.g. an
 * Essentials hoodie in grey XXS. The sizes come from the site (every product page, sold out or not) and from the StockX
 * catalogue we keep (KickDB: the XXS of an Essentials hoodie exists there, without a barcode, and the site page has no
 * XXS). Read-only: one Shopify search, one indexed KickDB read.
 */

const SEARCH = /* GraphQL */ `
  query RestockCatalogSearch($q: String!) {
    products(first: 8, query: $q, sortKey: RELEVANCE) {
      nodes {
        id
        title
        status
        featuredImage { url }
        variants(first: 100) { nodes { id title barcode sku selectedOptions { name value } } }
      }
    }
  }
`;

type ShopifyProduct = {
  id: string;
  title: string;
  status: string;
  featuredImage?: { url?: string | null } | null;
  variants?: { nodes?: Array<{ id: string; title: string | null; barcode: string | null; sku: string | null; selectedOptions?: Array<{ name?: string; value?: string }> | null }> };
};

async function stockxRows(db: PrismaClient, styles: string[]): Promise<StockxRow[]> {
  if (!styles.length) return [];
  return db.$queryRaw<StockxRow[]>(Prisma.sql`
    SELECT upper(p."styleId") AS "styleId", p."name", p."imageUrl", v."kickdbVariantId" AS "variantId", v."sizeUs", v."sizeEu", coalesce(v."gtin", v."ean") AS "gtin"
    FROM "KickDBProduct" p
    JOIN "KickDBVariant" v ON v."productId" = p."id"
    WHERE p."styleId" IN (${Prisma.join(styles)}) AND v."notFound" IS NOT TRUE
    LIMIT 2000`);
}

export async function searchRestockCatalog(
  db: PrismaClient,
  input: { q?: string | null; gtin?: string | null; style?: string | null }
): Promise<{ products: CatalogProduct[] }> {
  const query = catalogSearchQuery(input);
  if (!query) return { products: [] };
  const { data, errors } = await shopifyGraphQL<{ products?: { nodes?: ShopifyProduct[] } }>(SEARCH, { q: query });
  if (errors?.length) throw new SupplierOrderError("Recherche sur le site impossible pour l'instant : réessayer dans une minute.", 502);

  const products: CatalogProduct[] = (data?.products?.nodes ?? []).map((p) => {
    const sizes: CatalogSize[] = (p.variants?.nodes ?? []).map((v) => {
      const option = (v.selectedOptions ?? []).find((o) => /taille|size/i.test(String(o.name ?? "")))?.value;
      return { key: v.id, sizeLabel: squash(option || v.title) || "?", gtin: cleanGtin(v.barcode), sku: squash(v.sku) || null, onSite: true };
    });
    const styleCode = sizes.map((s) => styleFromSku(s.sku, s.sizeLabel)).find(Boolean) ?? null;
    return { key: p.id, title: p.title, status: p.status, imageUrl: p.featuredImage?.url ?? null, styleCode, sizes };
  });

  const style = squash(input.style).toUpperCase() || null;
  const styles = [...new Set([...products.map((p) => p.styleCode), style].filter((s): s is string => Boolean(s)))].slice(0, 10);
  const rows = await stockxRows(db, styles).catch(() => [] as StockxRow[]);
  const byStyle = new Map<string, StockxRow[]>();
  for (const r of rows) byStyle.set(r.styleId, [...(byStyle.get(r.styleId) ?? []), r]);

  for (const p of products) p.sizes = addStockxSizes(p.sizes, p.styleCode ? (byStyle.get(p.styleCode) ?? []) : []);
  // A model the site no longer has at all: its StockX sizes alone.
  if (!products.length && style && byStyle.get(style)?.length) {
    const r = byStyle.get(style)!;
    products.push({ key: `stx:${style}`, title: r[0].name ?? style, status: null, imageUrl: r[0].imageUrl, styleCode: style, sizes: addStockxSizes([], r) });
  }
  return { products };
}
