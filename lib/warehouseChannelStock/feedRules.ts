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

const centimes = (chf: number) => Math.round(chf * 100);
const usablePrice = (chf: number | null | undefined): chf is number => typeof chf === "number" && Number.isFinite(chf) && chf > 0;

/**
 * « Our pair, or the offer elected for this barcode? » (Théo, decided 2026-12-10). For one barcode our own pair is
 * published only when it is the better deal. The elected offer (partner NER, StockX dropship...) keeps the row,
 * untouched, only when it is IN STOCK and its final Galaxus price (ex VAT, as the price file would publish it
 * without the warehouse) is strictly LOWER than ours, compared to the centime. Ours wins on a tie, when the
 * elected offer is sold out or has no usable price, and when our pair has no validated price (it then goes out
 * at the catalogue price, the same number). No pair of ours behind the row: false, there is nothing to publish.
 * PURE.
 */
export function warehouseWins(args: {
  warehouseQty: number;
  warehousePriceChf: number | null | undefined;
  electedPriceChf: number | null | undefined;
  electedInStock: boolean;
}): boolean {
  if (!(Math.floor(Number(args.warehouseQty) || 0) > 0)) return false;
  if (!usablePrice(args.warehousePriceChf)) return true;
  if (!usablePrice(args.electedPriceChf)) return true;
  if (args.electedInStock && centimes(args.electedPriceChf) < centimes(args.warehousePriceChf)) return false;
  return true;
}

/**
 * The row the price file and the stock file both work from, once « our pair or the elected offer » is decided.
 * Ours wins: the overlay row as it is (warehouse price, quantity, 2-day route). The elected offer wins: the row the
 * Shopify location copy gave before the overlay (`withoutWarehouse`, undefined when there was none), so neither
 * file sees a warehouse price, quantity or route for it. Each route hands in its own price and stock rules as
 * functions (called only when a warehouse price is at stake), so no pricing logic is duplicated and the two files
 * decide on the same inputs. A row without pairs of ours is returned as it is.
 */
export function physicalAfterElection(
  physical: PhysicalStockRow | undefined,
  elected: { priceChf: () => number | null | undefined; inStock: (withoutWarehouse: PhysicalStockRow | undefined) => boolean }
): PhysicalStockRow | undefined {
  const { qty, priceChf } = warehouseOfferTerms(physical);
  if (!physical || qty <= 0) return physical;
  const withoutWarehouse = physical.withoutWarehouse ?? undefined;
  let electedPriceChf: number | null | undefined = null;
  let electedInStock = false;
  if (priceChf != null) {
    electedPriceChf = elected.priceChf();
    // Only a cheaper elected offer can keep the row: its stock matters only then.
    if (usablePrice(electedPriceChf) && centimes(electedPriceChf) < centimes(priceChf)) electedInStock = elected.inStock(withoutWarehouse);
  }
  return warehouseWins({ warehouseQty: qty, warehousePriceChf: priceChf, electedPriceChf, electedInStock }) ? physical : withoutWarehouse;
}

/** The assortment reasons that are only about price (the 300 CHF cap and the outlier checks). */
const PRICE_ONLY_BLOCKS: ReadonlySet<string> = new Set(["price_outlier", "shoe_over_cap", "size_price_outlier"]);

/**
 * Théo, 2026-12-17: the price caps never hide a pair we hold in the warehouse (it is ours, on the shelf, ready
 * in 48 hours). Every other reason (category, brand, food…) still applies, except those `liftsWithOurPair` names:
 * the reasons about the row's own supplier or kind that our WHS_ row is free of (assortmentPolicy
 * warehousePairLiftsAssortmentBlock), for a row of another supplier that carries our pairs. PURE.
 */
export function assortmentBlockWithWarehouse<R extends string>(
  reason: R | null,
  physical: PhysicalStockRow | null | undefined,
  liftsWithOurPair?: (reason: R) => boolean
): R | null {
  if (!reason) return null;
  if (warehouseOfferTerms(physical).qty <= 0) return reason;
  if (PRICE_ONLY_BLOCKS.has(reason)) return null;
  return liftsWithOurPair?.(reason) ? null : reason;
}

/**
 * The row's own offer is blocked (its supplier is switched off, its kind is not sold…) and only our pair lifted the
 * block: that offer must never keep the row, whatever its price — only our pair is published. PURE.
 */
export function ownOfferBlockedForWarehouse<R extends string>(rawReason: R | null, liftedReason: R | null): boolean {
  return Boolean(rawReason) && !liftedReason && !PRICE_ONLY_BLOCKS.has(rawReason as string);
}
