/**
 * Depositor payouts: switches and defaults (env, same convention as the warehouse module).
 *
 *   PARTNER_PAYOUTS=1            switch it on (OFF by default: no loop, no API, no page, no menu entry)
 *   PARTNER_PAYOUTS_SINCE        ISO date: sales shipped from then on are settled the first time the loop runs
 *                                (default: the moment the loop first runs, so no past sale is ever settled by surprise)
 *   PAYOUT_DEBTOR_NAME / PAYOUT_DEBTOR_IBAN / PAYOUT_DEBTOR_BIC   the account the transfers leave from (pain.001 export)
 *   PAYOUT_DEBTOR_STREET / _POSTCODE / _CITY / _COUNTRY           optional postal address of that account holder
 */

export function isPartnerPayoutsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.PARTNER_PAYOUTS ?? "").trim() === "1";
}

/** Owner decisions of 2026-12-10 when an agreement does not say otherwise. */
export const DEFAULT_COMMISSION_BP = 1000; // 10 %
export const DEFAULT_FREQUENCY = "BIWEEKLY" as const;
export const DEFAULT_RETURN_WINDOW_DAYS = 14;
export const DEFAULT_MIN_PAYOUT_RAPPEN = 5000; // CHF 50.00

/** A changed IBAN is held this long before it can be validated and paid. */
export const IBAN_HOLD_HOURS = 48;

export const CURRENCY = "CHF" as const;

export type DebtorConfig = {
  name: string;
  iban: string;
  bic: string | null;
  street: string | null;
  postCode: string | null;
  city: string | null;
  country: string;
};

export function debtorFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<DebtorConfig> {
  const get = (k: string) => String(env[k] ?? "").trim();
  return {
    name: get("PAYOUT_DEBTOR_NAME") || undefined,
    iban: get("PAYOUT_DEBTOR_IBAN") || undefined,
    bic: get("PAYOUT_DEBTOR_BIC") || null,
    street: get("PAYOUT_DEBTOR_STREET") || null,
    postCode: get("PAYOUT_DEBTOR_POSTCODE") || null,
    city: get("PAYOUT_DEBTOR_CITY") || null,
    country: get("PAYOUT_DEBTOR_COUNTRY").toUpperCase() || "CH",
  };
}
