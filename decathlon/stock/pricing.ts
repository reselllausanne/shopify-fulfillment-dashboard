/**
 * Price of a warehouse pair on Decathlon. PURE.
 *
 * Rule: a sale there leaves at least what the same pair leaves on Galaxus, once Decathlon has taken everything.
 * The warehouse price is what Galaxus pays us (excluding VAT, one parcel to send); on Decathlon the customer price
 * must also carry their commission, the VAT they keep back, the returns and their monthly fees.
 *
 * Measured on every transaction of 2026 (447 lines, 92 769 CHF, read 2026-12-28):
 *   commission   17.00 % of the price VAT included, on every category, no VAT on it; given back on a refund
 *   VAT          8.1 % included in the price, kept and paid by Decathlon itself (never received by us)
 *   returns      80 parcels back on 423 orders (19 %); the return label is Decathlon's, our own parcel is lost
 *   fixed fees   70 CHF subscription + 93 CHF « Data as a service » a month, taken from the payout
 */
export const DECATHLON_COMMISSION = 0.17;
export const DECATHLON_VAT = 0.081;

export type DecathlonCosts = {
  /** Our parcel to one customer. */
  parcelChf: number;
  /** The parcel already counted in a Galaxus price. */
  galaxusParcelChf: number;
  returnRate: number;
  /** Control and shelving of a pair that comes back, on top of the parcel lost. */
  returnHandlingChf: number;
  monthlyFeesChf: number;
  /** Sales the monthly fees are spread on: low on purpose. */
  monthlySales: number;
};

export const DECATHLON_COSTS: DecathlonCosts = { parcelChf: 9, galaxusParcelChf: 7, returnRate: 0.2, returnHandlingChf: 3, monthlyFeesChf: 163, monthlySales: 30 };

/** Above this a pair is not offered (rule kept from the old catalogue). */
export const DECATHLON_MAX_PRICE_CHF = 400;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** What Decathlon pays for a sale at this customer price: price − commission − VAT, each rounded as they round it. */
export function decathlonPayout(priceChf: number, commissionRate: number = DECATHLON_COMMISSION): number {
  return round2(priceChf - round2(priceChf * commissionRate) - round2(priceChf - priceChf / (1 + DECATHLON_VAT)));
}

/** What a kept sale must bring on top of the warehouse price: the dearer parcel, its share of returns and fees. */
export function decathlonExtraCosts(c: DecathlonCosts = DECATHLON_COSTS): number {
  const returns = (c.returnRate / (1 - c.returnRate)) * (c.parcelChf + c.returnHandlingChf);
  return round2(c.parcelChf - c.galaxusParcelChf + returns + c.monthlyFeesChf / c.monthlySales);
}

export type DecathlonPriceInput = {
  /** The price in force for the pair that sells next (own or depositor). */
  warehousePriceChf: number;
  /** Known purchase cost, when there is one: never sold under it. */
  costChf?: number | null;
  /** Price of the same article on our own site when it is set by hand there: Decathlon is never cheaper. */
  sitePriceChf?: number | null;
  /** The highest commission Decathlon really took lately, when it is above the known one. */
  commissionRate?: number | null;
};

/** Whole francs, rounded up; null when the pair cannot be priced or goes over the ceiling. */
export function decathlonListPrice(input: DecathlonPriceInput, costs: DecathlonCosts = DECATHLON_COSTS): { priceChf: number; payoutChf: number; neededChf: number } | { priceChf: null; reason: "NO_PRICE" | "OVER_CAP" } {
  const base = Math.max(Number(input.warehousePriceChf) || 0, Number(input.costChf) || 0);
  if (!(Number(input.warehousePriceChf) > 0)) return { priceChf: null, reason: "NO_PRICE" };
  const commission = Math.max(DECATHLON_COMMISSION, Number(input.commissionRate) || 0);
  const kept = 1 - commission - DECATHLON_VAT / (1 + DECATHLON_VAT);
  if (!(kept > 0.3)) return { priceChf: null, reason: "NO_PRICE" };
  const neededChf = round2(base + decathlonExtraCosts(costs));
  let priceChf = Math.max(Math.floor(neededChf / kept), Math.ceil(Number(input.sitePriceChf) || 0));
  // Decathlon rounds each deduction to the cent: the first whole price whose money really received is enough.
  while (decathlonPayout(priceChf, commission) < neededChf) priceChf += 1;
  if (priceChf > DECATHLON_MAX_PRICE_CHF) return { priceChf: null, reason: "OVER_CAP" };
  return { priceChf, payoutChf: decathlonPayout(priceChf, commission), neededChf };
}
