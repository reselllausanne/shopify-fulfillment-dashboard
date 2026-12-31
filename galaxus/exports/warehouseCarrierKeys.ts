/**
 * Old Galaxus records of other suppliers that may carry our warehouse pairs (Théo, 2026-12-23: « match sur les
 * produits déjà créés à l'époque », until Galaxus says why it no longer activates the records it creates).
 *
 * Only plain dropship suppliers that have no partner account: an order on their key is not shown to anyone else
 * and is not counted in a partner's payout. NER (partner portal and payouts) and GLD (manual Golden flow) are left
 * out, and so are the hard-removed suppliers (EXL…: their rows are never built, see hardRemovedSuppliers). REI and
 * WEL rows are built but blocked (supplier_disabled): our pair lifts that block (assortmentPolicy
 * warehousePairLiftsAssortmentBlock). STX keys need nothing here: an order on them already ships from our shelf
 * when we hold the barcode.
 */
export const WAREHOUSE_CARRIER_SUPPLIER_PREFIXES: ReadonlySet<string> = new Set(["REI", "WEL"]);

/** REI_… or WEL_… ProviderKey (case ignored). */
export function isWarehouseCarrierSupplierKey(providerKey: string | null | undefined): boolean {
  const prefix = /^([A-Za-z]{2,6})_/.exec(String(providerKey ?? "").trim())?.[1]?.toUpperCase();
  return Boolean(prefix && WAREHOUSE_CARRIER_SUPPLIER_PREFIXES.has(prefix));
}
