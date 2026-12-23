/**
 * One barcode, one offer, for our warehouse rows.
 *
 * The GTIN election runs on each catalogue row's own barcode. A StockX row whose barcode was remapped (US code ↔ EU
 * code of one size) keeps feeding its old key through the listing alias (galaxus/exports/listingAlias.ts), so its
 * stock and price lines can carry the very barcode our in-stock WHS_ row won: two offers for one product (8 adidas
 * sizes on 2026-12-23). The WHS_ row is the one our pairs ride on, and the product file names it: the other key's
 * stock and price lines are left out.
 */

/** The barcode a ProviderKey carries (digits after PREFIX_, leading zeros dropped), or null. */
export function providerKeyBarcode(providerKey: string): string | null {
  const i = providerKey.indexOf("_");
  if (i <= 0) return null;
  const digits = providerKey.slice(i + 1).trim();
  if (!/^\d{8,14}$/.test(digits)) return null;
  return digits.replace(/^0+/, "") || null;
}

/**
 * Keys (not WHS_) of the files whose barcode one of our in-stock WHS_ keys of the same files carries.
 * `inStockWarehouseKeys`: WHS_ keys with pairs (SupplierVariant whs:… stock > 0).
 */
export function warehouseBarcodeDuplicateKeys(fileKeys: Iterable<string>, inStockWarehouseKeys: ReadonlySet<string>): string[] {
  const keys = [...new Set(fileKeys)];
  const ours = new Set<string>();
  for (const key of keys) {
    if (!/^WHS_/i.test(key) || !inStockWarehouseKeys.has(key)) continue;
    const barcode = providerKeyBarcode(key);
    if (barcode) ours.add(barcode);
  }
  if (!ours.size) return [];
  return keys.filter((key) => !/^WHS_/i.test(key) && ours.has(providerKeyBarcode(key) ?? ""));
}
