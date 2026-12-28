/**
 * Shopify pages that several StockX products point to (often the men's and the women's version).
 *
 * 2026-12-28: on 1,304 such pages, a size could show the price of the other product. When a size of
 * product B was not on the page, B's price went to the same size number, although that size carried
 * the barcode of product A. The nightly barcode check put A's price back, the next move of B
 * overwrote it again.
 */

/** Which StockX products (by slug) own each barcode of the shared pages. Keys come from `gtinKey`. */
export type BarcodeOwners = ReadonlyMap<string, ReadonlySet<string>>;

export function buildBarcodeOwners(
  rows: ReadonlyArray<{ slug: string | null; gtin: string | null; ean: string | null }>,
  gtinKey: (value: string | null) => string
): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.slug) continue;
    for (const key of [gtinKey(row.gtin), gtinKey(row.ean)]) {
      if (!key) continue;
      const slugs = owners.get(key);
      if (slugs) slugs.add(row.slug);
      else owners.set(key, new Set([row.slug]));
    }
  }
  return owners;
}

/** May a size of product `slug` be matched, by its number only, to the page's size holding this barcode? */
export function sizeMatchAllowed(barcodeKey: string, slug: string | null, owners: BarcodeOwners): boolean {
  if (!barcodeKey) return true;
  const slugs = owners.get(barcodeKey);
  return !slugs || (slug != null && slugs.has(slug));
}
