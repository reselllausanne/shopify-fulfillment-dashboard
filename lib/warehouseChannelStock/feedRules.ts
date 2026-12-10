import type { PhysicalStockRow } from "@/shopify/inventory/physicalAvailability";

/**
 * How the Galaxus price file treats a row behind which the warehouse mirror put pairs (overlayWarehouseStock).
 * PURE. A row the overlay did not touch (switch off, « shadow », barcode unknown to the warehouse) has no
 * `warehouseQty`: both functions then change nothing.
 */

/** Pairs of the warehouse module behind this row, and the price a person validated for them (published as it is). */
export function warehouseOfferTerms(physical: PhysicalStockRow | null | undefined): { qty: number; priceChf: number | null } {
  const qty = Math.max(0, Math.floor(Number(physical?.warehouseQty ?? 0)) || 0);
  const price = Number(physical?.warehousePriceChf);
  return { qty, priceChf: qty > 0 && Number.isFinite(price) && price > 0 ? price : null };
}

/**
 * The stock file publishes a warehouse pair on its own quantity whatever the dropship side says (sold out on
 * StockX, lane not publishable): the price row must go out with it, or Galaxus has a quantity without a price.
 */
export function offerStockWithWarehouse(effectiveStock: number, physical: PhysicalStockRow | null | undefined): number {
  const { qty } = warehouseOfferTerms(physical);
  if (qty <= 0 || effectiveStock > 0) return effectiveStock;
  return Math.max(qty, Math.floor(Number(physical?.bussignyQty ?? 0)) || 0);
}
