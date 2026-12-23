import type { Query } from "./load";

/**
 * « Livraison 48 h » says one thing: the pair is on our shelf in Bussigny. The warehouse mirror sets the two flags that
 * carry it (variant custom.delivery_48h, product custom.physical_in_stock) for the barcodes it knows, but flags left
 * from the old AAA stock were never taken back: on 2026-12-23 Nike Maxfly 2, ASICS Gel-1130 White Clay Canyon and
 * New Balance 9060 Bisque (StockX only) showed the 48H badge and filled the 48 h collections, while ten products really
 * on the shelf were missing from them.
 *
 * This sweep makes Shopify match the warehouse table (WarehouseShopifyListing, qty > 0), the only source of 48 h since
 * 2026-12-16: every product either in a 48 h collection or carrying a warehouse pair is read, stale flags are set to
 * false and missing ones to true. A broken table must not wipe the collection in one pass: past `maxWrites` it refuses.
 */

export const LIVRAISON_48H_HANDLES = ["livraison-48h", "soldes-48h"] as const;

export type Stale48hShop = {
  /** Product ids (gid) of a collection, by handle; [] when the collection does not exist. */
  collectionProductIds(handle: string): Promise<string[]>;
  /** The product's flags; null when the product is gone. */
  readProduct(productId: string): Promise<{
    status: string;
    physicalInStock: boolean;
    variants: Array<{ id: string; delivery48h: boolean }>;
  } | null>;
  setFlags(writes: Stale48hWrite[]): Promise<{ ok: number; errors: string[] }>;
};

export type Stale48hWrite = { ownerId: string; key: "delivery_48h" | "physical_in_stock"; value: boolean };

export type Stale48hReport = {
  mode: "live" | "dry";
  products: number;
  writes: Stale48hWrite[];
  cleared: number;
  added: number;
  applied: number;
  refused: string | null;
  errors: string[];
};

export async function sweepStale48h(input: { q: Query; shop: Stale48hShop; live: boolean; maxWrites?: number }): Promise<Stale48hReport> {
  const maxWrites = input.maxWrites ?? 400;
  const truth = await input.q<{ productId: string | null; variantId: string | null }>(
    `SELECT "productId", "variantId" FROM "WarehouseShopifyListing" WHERE qty > 0 AND "variantId" IS NOT NULL`
  );
  const truthVariants = new Set(truth.map((r) => String(r.variantId)));
  const truthProducts = new Set(truth.map((r) => r.productId).filter((p): p is string => Boolean(p)));

  const products = new Set<string>(truthProducts);
  for (const handle of LIVRAISON_48H_HANDLES) for (const id of await input.shop.collectionProductIds(handle)) products.add(id);

  const writes: Stale48hWrite[] = [];
  for (const productId of products) {
    const p = await input.shop.readProduct(productId);
    if (!p) continue;
    // A listing row without its product id still puts the product on the shelf through its variant.
    const onShelf = truthProducts.has(productId) || p.variants.some((v) => truthVariants.has(v.id));
    if (p.physicalInStock !== onShelf) writes.push({ ownerId: productId, key: "physical_in_stock", value: onShelf });
    for (const v of p.variants) {
      const want = truthVariants.has(v.id);
      if (v.delivery48h !== want) writes.push({ ownerId: v.id, key: "delivery_48h", value: want });
    }
  }
  const cleared = writes.filter((w) => !w.value).length;
  const added = writes.length - cleared;
  const report: Stale48hReport = { mode: input.live ? "live" : "dry", products: products.size, writes, cleared, added, applied: 0, refused: null, errors: [] };
  if (truthProducts.size === 0 && cleared > 0) {
    report.refused = "the warehouse table has no pair on Shopify: nothing cleared (table empty or unreadable?)";
    return report;
  }
  if (writes.length > maxWrites) {
    report.refused = `${writes.length} flags to change > cap ${maxWrites}: nothing written, check the warehouse table`;
    return report;
  }
  if (!input.live || !writes.length) return report;
  const r = await input.shop.setFlags(writes);
  report.applied = r.ok;
  report.errors = r.errors;
  return report;
}
