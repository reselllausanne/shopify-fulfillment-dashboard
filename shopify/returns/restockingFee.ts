/**
 * Return fees on Shopify returns, by the rule Théo decided on 2026-12-09 (it replaces the old 10 %):
 * - a return is asked within 14 days of delivery (public portal: shopify/returns/returnWindow.ts);
 * - money back to the card / original payment (TWINT): no return fee (rule of 2026-12-20: the customer already
 *   paid, the money stays in the shop);
 * - store credit (or an exchange): CHF 10 offered on top and a prepaid return label. Shopify refuses a store-credit
 *   refund above what the order can still refund, so the bonus is credited apart (not done here);
 * - delivered in the EU: full refund, no fee.
 * Same numbers as lib/sav/returnFees.ts (SAV order file, PR #730): keep both in step until one imports the other.
 *
 * SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT still overrides the card fee (e.g. to test another rate). It is read at
 * each call, never at import, so the ops pages can import the constants of this file.
 */

export const RETURN_CARD_FEE_PERCENT = 0;
export const RETURN_STORE_CREDIT_BONUS_PERCENT = 0;
/** Offered on top of a store-credit refund (rule of 2026-12-20). */
export const RETURN_STORE_CREDIT_BONUS_CHF = 10;

/** The 27 member states (ISO 3166-1 alpha-2, as Shopify writes them). Switzerland and Liechtenstein are not in it. */
export const EU_COUNTRY_CODES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK",
]);

const countryOf = (code: string | null | undefined): string => String(code ?? "").trim().toUpperCase();

export const isEuCountry = (code: string | null | undefined): boolean => EU_COUNTRY_CODES.has(countryOf(code));

type Env = Record<string, string | undefined>;

/**
 * Card fee in percent: SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT when it is a number from 0 to 100 (the override
 * wins), else the rule (0 %). Unset, empty or not a number: the rule.
 */
export function resolveReturnRestockingFeePercent(env: Env = process.env): number {
  const raw = String(env.SHOPIFY_RETURN_RESTOCKING_FEE_PERCENT ?? "").trim();
  if (!raw) return RETURN_CARD_FEE_PERCENT;
  const configured = Number(raw);
  return Number.isFinite(configured) && configured >= 0 && configured <= 100 ? configured : RETURN_CARD_FEE_PERCENT;
}

/**
 * Fee set by default on a return delivered to `countryCode`: none in the EU (full refund, whatever the override
 * says), else the card fee. Unknown country: the card fee.
 */
export function defaultReturnRestockingFeePercent(countryCode?: string | null, env: Env = process.env): number {
  return isEuCountry(countryCode) ? 0 : resolveReturnRestockingFeePercent(env);
}

/** Restocking fee for the lines of a new Shopify return; undefined (no fee on the lines) when the default is 0. */
export function defaultReturnRestockingFeeInput(
  countryCode?: string | null,
  env: Env = process.env
): { percentage: number } | undefined {
  const percentage = defaultReturnRestockingFeePercent(countryCode, env);
  return percentage > 0 ? { percentage } : undefined;
}

export type ReturnFeeRule = {
  /** Delivery country (two letters), null when unknown. */
  countryCode: string | null;
  eu: boolean;
  /** Deducted when the money goes back to the card / original payment (0 in the EU). */
  cardFeePercent: number;
  /** Added by the rule when the customer takes store credit (percent). */
  storeCreditBonusPercent: number;
  /** Flat CHF offered on top of a store-credit refund. */
  storeCreditBonusChf: number;
};

/** The rule for one delivery country, with this server's card fee: what the ops pages show next to an amount. */
export function returnFeeRuleFor(countryCode?: string | null, env: Env = process.env): ReturnFeeRule {
  const code = countryOf(countryCode) || null;
  return {
    countryCode: code,
    eu: isEuCountry(code),
    cardFeePercent: defaultReturnRestockingFeePercent(code, env),
    storeCreditBonusPercent: RETURN_STORE_CREDIT_BONUS_PERCENT,
    storeCreditBonusChf: RETURN_STORE_CREDIT_BONUS_CHF,
  };
}

export type RestockingFeeComputation = {
  restockingFeeTotal: number;
  netAmount: number;
  appliedDefaultPercent: boolean;
};

/**
 * Sum Shopify line fees; fall back to the default % on gross when none configured. With the delivery country
 * known, an EU return has no default fee (a fee Shopify set on its lines still counts).
 */
export function computeReturnRestockingFeeTotal(input: {
  lineItems: Array<Record<string, unknown>>;
  grossAmount: number;
  countryCode?: string | null;
}): RestockingFeeComputation {
  const grossAmount = Number(input.grossAmount);
  let restockingFeeTotal = 0;

  for (const line of input.lineItems) {
    const lineFee = Number(line?.restockingFeeAmount);
    if (Number.isFinite(lineFee) && lineFee > 0) {
      restockingFeeTotal += lineFee * (Number(line?.quantity) || 1);
      continue;
    }
    const percent = Number(line?.restockingFeePercent);
    if (Number.isFinite(percent) && percent > 0) {
      const unit = Number(line?.unitAmount) || 0;
      const qty = Number(line?.quantity) || 1;
      restockingFeeTotal += (unit * qty * percent) / 100;
    }
  }

  restockingFeeTotal = Number(restockingFeeTotal.toFixed(2));

  const defaultPercent = defaultReturnRestockingFeePercent(input.countryCode);
  if (
    restockingFeeTotal <= 0 &&
    Number.isFinite(grossAmount) &&
    grossAmount > 0 &&
    defaultPercent > 0
  ) {
    restockingFeeTotal = Number(
      ((grossAmount * defaultPercent) / 100).toFixed(2)
    );
    return {
      restockingFeeTotal,
      netAmount: Number(Math.max(0, grossAmount - restockingFeeTotal).toFixed(2)),
      appliedDefaultPercent: true,
    };
  }

  return {
    restockingFeeTotal,
    netAmount: Number(Math.max(0, grossAmount - restockingFeeTotal).toFixed(2)),
    appliedDefaultPercent: false,
  };
}
