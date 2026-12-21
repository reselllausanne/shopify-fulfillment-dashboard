/**
 * Who pays the price difference of a size exchange (rule of 2026-12-21, Théo):
 * - the new size costs less than 20 more than the pair paid: the difference is offered (a discount on the exchange
 *   line in Shopify), nothing to pay, nothing for the SAV to do;
 * - 20 or more: the customer pays it, invoiced by Shopify once the returned pair is checked ok;
 * - cheaper: the difference goes back to the customer.
 *
 * Pure and client-safe (the returns portal shows « même prix » for an offered difference).
 */

/** A dearer size costing strictly less than this much more is offered. */
export const EXCHANGE_OFFER_BELOW = 20;

export type ExchangeSplit = {
  /** Offered by the shop (discount on the exchange line). */
  offered: number;
  /** To be paid by the customer. */
  due: number;
  /** To be given back to the customer. */
  credit: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Splits the unit price difference (new size − paid pair) into offered / due / credit. Unknown → all zero. */
export function exchangeSplit(delta: number | null | undefined): ExchangeSplit {
  const d = typeof delta === "number" && Number.isFinite(delta) ? round2(delta) : 0;
  if (d > 0 && d < EXCHANGE_OFFER_BELOW) return { offered: d, due: 0, credit: 0 };
  if (d > 0) return { offered: 0, due: d, credit: 0 };
  return { offered: 0, due: 0, credit: d < 0 ? -d : 0 };
}
