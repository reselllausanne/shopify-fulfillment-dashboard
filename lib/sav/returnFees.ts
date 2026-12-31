/**
 * What a returned article gives back to the customer (rule of 2026-12-20):
 * - a voluntary return is accepted within 14 days of delivery: delivered on the 1st, asked on the 15th is still in
 *   time (day 14), on the 16th it is not (day 15). Days are counted on the Swiss calendar;
 * - back to the original payment (card, TWINT): full amount, no return fee, but the customer buys his return
 *   label at the Post;
 * - store credit (or an exchange): CHF 10 offered on top, and we pay the prepaid return label. The SAV always
 *   offers both;
 * - delivered in the EU: back to the original payment in full, no fee. A voluntary return there is a withdrawal
 *   from the contract (Directive 2011/83/EU, art. 9 to 14): the articles are refunded and, when the whole order is
 *   withdrawn, the standard delivery cost too (art. 13; a dearer delivery the customer chose is not owed beyond
 *   the standard one). The return postage stays with the customer, and there is no Post label from the EU: he
 *   sends the parcel to our address (lib/sav/returnAddress.ts). The return refund itself pays back the articles
 *   only: the delivery cost is refunded apart, with « Rembourser la livraison » when the whole order is back
 *   (lib/sav/rules.ts), and the SAV sheet says so (lib/sav/actions.ts).
 * An amount with a fee or a bonus is rounded to 0.05 CHF; a full refund stays exact (it is what was paid).
 *
 * Pure: no database, no network. Only voluntary returns follow this rule: a defect or a wrong article is our
 * fault and is decided with Théo (see isVoluntaryReturnReason).
 */

export type ReturnFeePolicy = {
  /** Last day to ask for a return, counted from the delivery day (that day included). */
  windowDays: number;
  /** Deducted when the money goes back to the card / original payment. */
  cardFeePercent: number;
  /** Added when the customer takes store credit instead (percent of the amount). */
  storeCreditBonusPercent: number;
  /** Flat amount (in the order currency) added when the customer takes store credit. */
  storeCreditBonusFlat: number;
  /** Delivered in the EU: no fee on the original payment. */
  euFullRefund: boolean;
  /** Delivered in the EU: store credit still carries the bonus. Not said in the rule of 2026-12-09: to confirm with Théo. */
  euStoreCreditBonus: boolean;
};

export const RETURN_FEE_POLICY: ReturnFeePolicy = {
  windowDays: 14,
  cardFeePercent: 0,
  storeCreditBonusPercent: 0,
  storeCreditBonusFlat: 10,
  euFullRefund: true,
  euStoreCreditBonus: true,
};

/** The 27 member states (ISO 3166-1 alpha-2, as the shop writes them). Switzerland and Liechtenstein are not in it. */
export const EU_COUNTRY_CODES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK",
]);

export const isEuCountry = (code: string | null | undefined): boolean => EU_COUNTRY_CODES.has(String(code ?? "").trim().toUpperCase());

/** A defect, a damaged or a wrong article is not a voluntary return: no fee, decided with Théo. */
export function isVoluntaryReturnReason(code: string | null | undefined): boolean {
  const c = String(code ?? "").trim().toUpperCase().replace(/[^A-Z]+/g, "_");
  return !/DEFECT|DAMAGE|WRONG_ITEM|NOT_AS_DESCRIBED|NON_CONFORM/.test(c);
}

/**
 * An EU withdrawal: delivered in the EU, sent back of the customer's own will, for money back. Never an exchange,
 * never a defect or a wrong article (our fault, other rules). It is the case the withdrawal function covers
 * (Directive (EU) 2023/2673, art. 11a of the Consumer Rights Directive; § 356a BGB in Germany): a button
 * "Confirm withdrawal", then an acknowledgement with the articles and the date and time of receipt.
 */
export function isEuWithdrawal(input: { countryCode: string | null | undefined; reasonCodes: (string | null | undefined)[]; exchange?: boolean }): boolean {
  return isEuCountry(input.countryCode) && !input.exchange && input.reasonCodes.length > 0 && input.reasonCodes.every(isVoluntaryReturnReason);
}

/**
 * The fee policy of one return file (2026-12-17):
 * - a voluntary return: the rule as it stands (card in full, store credit +10 CHF, EU in full);
 * - a defect or a wrong article (our fault): no fee on the card, the store credit bonus stays (the customer's choice);
 * - a parcel that came back undelivered (no Shopify return behind it): what was paid, in full, no fee and no bonus;
 * - store credit opened by the SAV without the bonus (Théo, 2026-12-26): a customer who changes size or model and
 *   chooses it himself on the shop gets what he paid, the CHF 10 are not there to win him over.
 */
export function feePolicyFor(file: { reasonCode: string | null | undefined; undeliverable?: boolean | null; creditBonus?: boolean | null }, policy: ReturnFeePolicy = RETURN_FEE_POLICY): ReturnFeePolicy {
  if (file.creditBonus === false) return feePolicyFor({ ...file, creditBonus: null }, { ...policy, storeCreditBonusPercent: 0, storeCreditBonusFlat: 0 });
  if (file.undeliverable) return { ...policy, cardFeePercent: 0, storeCreditBonusPercent: 0, storeCreditBonusFlat: 0 };
  if (!isVoluntaryReturnReason(file.reasonCode)) return { ...policy, cardFeePercent: 0 };
  return policy;
}

const DAY = 86_400_000;
const ZURICH_DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" });

const toDate = (v: string | Date | null | undefined): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Day number of a moment on the Swiss calendar (a late evening in UTC can already be the next day in Lausanne). */
function zurichDay(d: Date): number {
  const parts = ZURICH_DAY.formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Math.round(Date.UTC(get("year"), get("month") - 1, get("day")) / DAY);
}

const ZURICH_MINUTE = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const RECEIVED_AT: Record<"fr" | "de" | "en", (day: string, time: string, zone: string) => string> = {
  fr: (day, time, zone) => `le ${day} à ${time} (heure suisse, ${zone})`,
  de: (day, time, zone) => `am ${day} um ${time} Uhr (Schweizer Zeit, ${zone})`,
  en: (day, time, zone) => `on ${day} at ${time} (Swiss time, ${zone})`,
};

/**
 * When an EU withdrawal reached us, inside a sentence: "le 23.12.2026 à 14:05 (heure suisse, UTC+1)". Swiss clock
 * (Europe/Zurich), and the time zone is always said (UTC+2 in summer). Empty when the moment is unreadable.
 */
export function withdrawalReceivedAt(at: string | Date | null | undefined, lang: "fr" | "de" | "en" = "fr"): string {
  const d = toDate(at);
  if (!d) return "";
  const parts = ZURICH_MINUTE.formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const wall = Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")), Number(get("hour")), Number(get("minute")));
  const offset = Math.round((wall - d.getTime()) / 3_600_000);
  return (RECEIVED_AT[lang] ?? RECEIVED_AT.fr)(`${get("day")}.${get("month")}.${get("year")}`, `${get("hour")}:${get("minute")}`, `UTC${offset < 0 ? "-" : "+"}${Math.abs(offset)}`);
}

/** Calendar days from the delivery day to `at` (Swiss calendar). Null when the delivery date is unknown. */
export function daysSinceDelivery(deliveredAt: string | Date | null | undefined, at: string | Date): number | null {
  const delivered = toDate(deliveredAt);
  const when = toDate(at);
  if (!delivered || !when) return null;
  // Asked before the estimated delivery (the estimate is shipped + 3 working days): still day 0.
  return Math.max(0, zurichDay(when) - zurichDay(delivered));
}

/** Last day a return can be asked for, as YYYY-MM-DD on the Swiss calendar. Null when the delivery date is unknown. */
export function lastReturnDay(deliveredAt: string | Date | null | undefined, windowDays = RETURN_FEE_POLICY.windowDays): string | null {
  const delivered = toDate(deliveredAt);
  if (!delivered) return null;
  return new Date((zurichDay(delivered) + windowDays) * DAY).toISOString().slice(0, 10);
}

/** CHF are rounded to 0.05 (cash rounding), other currencies to the cent. Half goes up, to the customer. */
const stepCents = (currency: string) => (currency.toUpperCase() === "CHF" ? 5 : 1);
const roundCents = (cents: number, currency: string) => {
  const step = stepCents(currency);
  return Math.round(cents / step + 1e-9) * step;
};

export function roundMoney(amount: number, currency = "CHF"): number {
  return roundCents(Math.round(amount * 100 * 1e6) / 1e6, currency) / 100;
}

export type ReturnItemInput = {
  /** What the customer paid for one unit, after discounts. */
  unitPrice: number;
  /** Units sent back (a partial return sends back fewer than were bought). */
  quantity: number;
};

export type ReturnRefundInput = {
  items: ReturnItemInput[];
  currency?: string | null;
  /** Delivery of the parcel, or its estimate. Unknown: the window cannot be checked (days = null). */
  deliveredAt: string | Date | null | undefined;
  /** When the customer asked for the return (the return file's date). Default: now. */
  requestedAt?: string | Date | null;
  /** Delivery country, two letters. */
  countryCode: string | null | undefined;
  policy?: ReturnFeePolicy;
};

export type ReturnRefundQuote = {
  currency: string;
  /** What the customer paid for the returned units. */
  gross: number;
  /** Days from delivery to the request; null when the delivery date is unknown. */
  days: number | null;
  /** True when asked within the window, or when the delivery date is unknown (nothing to check against). */
  withinWindow: boolean;
  /** Last day to ask (YYYY-MM-DD), when the delivery date is known. */
  lastDay: string | null;
  windowDays: number;
  eu: boolean;
  /** Back to the card / original payment. */
  card: { amount: number; fee: number; feePercent: number };
  /** As store credit. */
  storeCredit: { amount: number; bonus: number; bonusPercent: number };
};

export function quoteReturnRefund(input: ReturnRefundInput): ReturnRefundQuote {
  const policy = input.policy ?? RETURN_FEE_POLICY;
  const currency = String(input.currency || "CHF").trim().toUpperCase() || "CHF";
  // In cents from the start: 3 × 49.90 is 14970 cents, not 149.70000000000002.
  const grossCents = input.items.reduce((sum, item) => {
    const quantity = Math.floor(Number(item.quantity));
    const unit = Number(item.unitPrice);
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unit) || unit <= 0) return sum;
    return sum + Math.round(unit * 100) * quantity;
  }, 0);
  const eu = isEuCountry(input.countryCode);
  const days = daysSinceDelivery(input.deliveredAt, input.requestedAt ?? new Date());
  const feePercent = eu && policy.euFullRefund ? 0 : Math.max(0, policy.cardFeePercent);
  const bonusPercent = eu && !policy.euStoreCreditBonus ? 0 : Math.max(0, policy.storeCreditBonusPercent);
  const bonusFlatCents = eu && !policy.euStoreCreditBonus ? 0 : Math.round(Math.max(0, policy.storeCreditBonusFlat ?? 0) * 100);
  const cardCents = feePercent > 0 ? Math.min(grossCents, roundCents((grossCents * (100 - feePercent)) / 100, currency)) : grossCents;
  const creditCents =
    grossCents <= 0
      ? 0
      : bonusPercent > 0
        ? roundCents((grossCents * (100 + bonusPercent)) / 100, currency) + bonusFlatCents
        : grossCents + bonusFlatCents;
  return {
    currency,
    gross: grossCents / 100,
    days,
    withinWindow: days === null || days <= policy.windowDays,
    lastDay: lastReturnDay(input.deliveredAt, policy.windowDays),
    windowDays: policy.windowDays,
    eu,
    card: { amount: cardCents / 100, fee: (grossCents - cardCents) / 100, feePercent },
    storeCredit: { amount: creditCents / 100, bonus: (creditCents - grossCents) / 100, bonusPercent },
  };
}

/**
 * A store credit refund as Shopify takes it. The return refunds at most what was paid (Shopify refuses store credit
 * above the refundable amount), so the part above it, the bonus, is credited apart on the customer's store credit
 * account. Théo's cap can leave a smaller bonus, or none.
 */
export function splitStoreCredit(total: number, gross: number): { refund: number; bonus: number } {
  const totalCents = Math.max(0, Math.round(Number(total) * 100) || 0);
  const refundCents = Math.min(totalCents, Math.max(0, Math.round(Number(gross) * 100) || 0));
  return { refund: refundCents / 100, bonus: (totalCents - refundCents) / 100 };
}

/** "2026-12-15" → "15.12.2026", for sentences. */
export const swissDay = (isoDay: string | null): string => (isoDay && /^\d{4}-\d{2}-\d{2}/.test(isoDay) ? `${isoDay.slice(8, 10)}.${isoDay.slice(5, 7)}.${isoDay.slice(0, 4)}` : "");
