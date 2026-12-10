/**
 * A manual lock (`manualLock` + `manualPrice`) prices units we own or hold by
 * agreement: a warehouse pair, a partner lot, a fixed-price shelf item. That
 * price must never be paired with StockX ask depth: StockX units are bought on
 * demand at the live ask, so selling them at a liquidation / fixed retail price
 * loses money on every order.
 *
 * Rule:
 *   - not locked                 → null (caller uses the supplier stock)
 *   - locked, manualStock set    → manualStock (clamped at 0)
 *   - locked, manualStock empty  → 0 on StockX rows (their `stock` is the frozen
 *                                  StockX ask count); supplier stock elsewhere
 *
 * Physical warehouse pairs are added on top by the mirror merge
 * (`mergePhysicalWithDropship`, `liquidationLocked`), never by `stock`.
 */
export type ManualLockStockInput = {
  manualLock?: boolean | null;
  manualStock?: number | string | null;
  supplierVariantId?: string | null;
  providerKey?: string | null;
};

export function isStxSupplierRow(input: {
  supplierVariantId?: string | null;
  providerKey?: string | null;
}): boolean {
  const id = String(input.supplierVariantId ?? "").trim().toLowerCase();
  const pk = String(input.providerKey ?? "").trim().toUpperCase();
  return id.startsWith("stx_") || pk.startsWith("STX_");
}

function toInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveManualLockStock(input: ManualLockStockInput): number | null {
  if (!input.manualLock) return null;
  const manualStock = toInt(input.manualStock);
  if (manualStock !== null) return Math.max(0, manualStock);
  return isStxSupplierRow(input) ? 0 : null;
}
