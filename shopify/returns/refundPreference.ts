/** Max CHF credit / refund issued back to the original payment method. Above → store credit. */
export const ORIGINAL_PAYMENT_REFUND_MAX_CHF = 50;

export type RefundPreference = "original_payment" | "store_credit";

export function refundPreferenceForAmount(amountChf: number): RefundPreference {
  if (!Number.isFinite(amountChf) || amountChf <= 0) return "store_credit";
  return amountChf <= ORIGINAL_PAYMENT_REFUND_MAX_CHF
    ? "original_payment"
    : "store_credit";
}

/** Unit price delta: replacement − ordered. Positive = customer pays. */
export function unitPriceDelta(
  orderedUnit: number | null | undefined,
  replacementUnit: number | null | undefined
): number | null {
  if (orderedUnit == null || replacementUnit == null) return null;
  if (!Number.isFinite(orderedUnit) || !Number.isFinite(replacementUnit)) return null;
  return Number((replacementUnit - orderedUnit).toFixed(2));
}

/** What the customer asks for at the return request (public portal): money back to the payment method, or store credit. */
export type CustomerRefundChoice = "original_payment" | "store_credit";

export function normalizeRefundChoice(value: unknown): CustomerRefundChoice | null {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "store_credit" || v === "credit" || v === "avoir") return "store_credit";
  if (v === "original_payment" || v === "card" || v === "refund") return "original_payment";
  return null;
}

const CHOICE_NOTE_CARD = "[Choix client : remboursement carte/TWINT]";
const CHOICE_NOTE_CREDIT = "[Choix client : avoir magasin +10 CHF]";
/** Opened by the SAV without the bonus: the customer changes size or model himself (2026-12-26). */
const CHOICE_NOTE_CREDIT_PLAIN = "[Choix client : avoir magasin]";
/** Older notes, written before the +10 CHF rule (2026-12-20): still parsed. */
const CHOICE_NOTE_CREDIT_LEGACY = "[Choix client : avoir magasin +5 %]";

/** Marker written in the customer note of each return line: it travels with the return on Shopify, to the SAV file. */
export function refundChoiceNote(choice: CustomerRefundChoice, bonus = true): string {
  return choice === "store_credit" ? (bonus ? CHOICE_NOTE_CREDIT : CHOICE_NOTE_CREDIT_PLAIN) : CHOICE_NOTE_CARD;
}

export function parseRefundChoiceFromNote(note: string | null | undefined): CustomerRefundChoice | null {
  const text = String(note ?? "");
  if (text.includes(CHOICE_NOTE_CREDIT) || text.includes(CHOICE_NOTE_CREDIT_PLAIN) || text.includes(CHOICE_NOTE_CREDIT_LEGACY)) return "store_credit";
  if (text.includes(CHOICE_NOTE_CARD)) return "original_payment";
  return null;
}
