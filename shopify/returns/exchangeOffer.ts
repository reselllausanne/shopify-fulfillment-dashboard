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

/** What the new article really costs us, where it is best bought (lib/sav/exchangeCost.ts). CHF, all in, an estimate. */
export type PurchaseCost = { source: "StockX" | "GOAT"; chf: number; stockxChf: number | null; goatChf: number | null; url: string | null; /** On GOAT: the ask, and the US size to order there. */ usd?: number | null; sizeUs?: string | null };

/** Buying it costs less than this much more than the customer paid: he gets it at the same price. */
export const SAME_PRICE_BELOW = 50;

/** StockX asks this much more than the customer paid, or has none: only then is GOAT worth a look. */
export const GOAT_CHECK_ABOVE = 100;

/**
 * Is GOAT worth a look for this size? Only when the exchange would hardly be possible otherwise (Théo, 2026-12-26:
 * « pour toutes les paires, ça n'a aucun intérêt »): dearer on the site, and StockX has none or asks far more than
 * what the customer paid. `stockxChf` null: not to be had there.
 */
export function worthGoat(paid: number | null | undefined, price: number | null, stockxChf: number | null): boolean {
  if (paid == null || price === null || round2(price - paid) < EXCHANGE_OFFER_BELOW) return false;
  return stockxChf === null || round2(stockxChf - paid) >= GOAT_CHECK_ABOVE;
}

/**
 * What to ask of the customer for a dearer article, from our real cost and not from the price on the site: a size at
 * +282 on the site can cost us about what he paid (Théo, 2026-12-26, order #7901: « autant lui donner pour le même
 * prix »). The same price while we lose less than SAME_PRICE_BELOW on what he paid, else what it really costs us more.
 * Null: under 20 more, or cost unknown: the rule applies. The SAV can change it.
 */
export function suggestedCustomerPays(paid: number | null, delta: number | null, cost: PurchaseCost | null | undefined): number | null {
  if (paid === null || delta === null || !cost || delta < EXCHANGE_OFFER_BELOW) return null;
  const extra = round2(cost.chf - paid);
  return extra < SAME_PRICE_BELOW ? 0 : Math.min(round2(delta), Math.ceil(extra));
}

/** Where it is bought and for how much, in the SAV's words. */
export function costWords(cost: PurchaseCost): string {
  if (cost.source === "StockX") return `Nous coûte ≈ ${Math.round(cost.chf)} CHF sur StockX`;
  const size = cost.sizeUs ? `, taille US ${cost.sizeUs}` : "";
  return `Moins cher sur GOAT : ≈ ${Math.round(cost.chf)} CHF tout compris (neuf${size})${cost.stockxChf !== null ? `, contre ≈ ${Math.round(cost.stockxChf)} sur StockX` : ""}`;
}

/** What to tell the customer, word for word. */
export function sayToCustomer(due: number, currency = "CHF"): string {
  return due > 0 ? `À dire au client : ${due.toFixed(2)} ${currency} de plus` : "À dire au client : même prix, rien à payer";
}

/**
 * What the customer pays: what the SAV typed, else (`text` null, nothing touched) the suggestion, null being the rule.
 * Undefined: what is typed is not an amount from 0 to the difference.
 */
export function typedCustomerPays(text: string | null, delta: number, suggested: number | null = null): number | null | undefined {
  if (text === null) return suggested;
  const t = text.trim().replace(/['’\s]/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return undefined;
  return Number(t) <= round2(delta) ? Number(t) : undefined;
}

/** The same from a request body: a number from 0 up, null when absent, undefined when it is anything else. */
export function customerPaysFrom(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? round2(value) : undefined;
}
