/**
 * Who pays the price difference of a size exchange (rule of 2026-12-21, Théo):
 * - the new size costs less than 20 more than the pair paid: the difference is offered (a discount on the exchange
 *   line in Shopify), nothing to pay, nothing for the SAV to do;
 * - 20 or more: the customer pays it, invoiced by Shopify once the returned pair is checked ok;
 * - cheaper: the difference goes back to the customer.
 *
 * The SAV can decide otherwise when she records the exchange (Théo, 2026-12-26): offer the whole difference, or ask
 * only a part of it (the size costs less elsewhere than on our site). That is `customerPays`; the customer portal
 * never sends it.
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

/**
 * Splits the unit price difference (new size − paid pair) into offered / due / credit. Unknown → all zero.
 * `customerPays`: what the SAV asks of a dearer size, from 0 (all offered) to the whole difference. Null → the rule.
 */
export function exchangeSplit(delta: number | null | undefined, customerPays?: number | null): ExchangeSplit {
  const d = typeof delta === "number" && Number.isFinite(delta) ? round2(delta) : 0;
  if (d > 0 && typeof customerPays === "number" && Number.isFinite(customerPays)) {
    const due = round2(Math.min(d, Math.max(0, customerPays)));
    return { offered: round2(d - due), due, credit: 0 };
  }
  if (d > 0 && d < EXCHANGE_OFFER_BELOW) return { offered: d, due: 0, credit: 0 };
  if (d > 0) return { offered: 0, due: d, credit: 0 };
  return { offered: 0, due: 0, credit: d < 0 ? -d : 0 };
}

/** What the SAV typed. Null (nothing touched) → null, the rule; not an amount from 0 to the difference → undefined. */
export function typedCustomerPays(text: string | null, delta: number): number | null | undefined {
  if (text === null) return null;
  const t = text.trim().replace(/['’\s]/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return undefined;
  return Number(t) <= round2(delta) ? Number(t) : undefined;
}

/** The same from a request body: a number from 0 up, null when absent, undefined when it is anything else. */
export function customerPaysFrom(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? round2(value) : undefined;
}
