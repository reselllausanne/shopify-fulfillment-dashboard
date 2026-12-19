/**
 * Our own warehouse as a catalogue supplier (lib/warehouseCatalog): one SupplierVariant `whs:<gtin>` per barcode on
 * the shelf that no other catalogue row puts on Galaxus, ProviderKey `WHS_<gtin>`. The pairs are ours (or deposited
 * with us) and ship from our shelf: never bought elsewhere, never filtered by the supplier allow/block lists.
 */
export const WAREHOUSE_SUPPLIER_KEY = "whs";
export const WAREHOUSE_PROVIDER_PREFIX = "WHS";
export const WAREHOUSE_SUPPLIER_VARIANT_PREFIX = "whs:";

/** True for the warehouse supplier, whichever handle is given (supplier key, SupplierVariant id or ProviderKey). */
export function isWarehouseSupplier(input: {
  supplierKey?: string | null;
  supplierVariantId?: string | null;
  providerKey?: string | null;
}): boolean {
  if (String(input.supplierKey ?? "").trim().toLowerCase() === WAREHOUSE_SUPPLIER_KEY) return true;
  if (String(input.supplierVariantId ?? "").trim().toLowerCase().startsWith(WAREHOUSE_SUPPLIER_VARIANT_PREFIX)) return true;
  return /^WHS_/i.test(String(input.providerKey ?? "").trim());
}

export function warehouseSupplierVariantId(gtin: string): string {
  return `${WAREHOUSE_SUPPLIER_VARIANT_PREFIX}${gtin}`;
}

export function warehouseProviderKey(gtin: string): string {
  return `${WAREHOUSE_PROVIDER_PREFIX}_${gtin}`;
}
