/**
 * What a depositor's pair needs, besides its own state, to be sold. PURE: no database, no network.
 *
 * Owner rule: partners set the price they want (nothing here judges it) and an accepted partner may sell its pairs.
 * A depositor pair is refused only when
 *  - no price was entered for it (the price in force, > 0): there is nothing to sell it for;
 *  - its partner has no ACTIVE deposit agreement.
 * Own pairs are not concerned. Missing facts count as "not met": a depositor pair is never sold by default.
 * (Pairs of inactive partners are left out upstream, in warehouseChannelStock/load.ts.)
 */
export type DepositSaleFacts = {
  /** The partner has an ACTIVE deposit agreement. */
  agreementActive: boolean;
  /** A price is in force for this pair (status VALIDATED = set by the partner or staff; > 0). Not a price "validated by us". */
  hasPrice: boolean;
};

export const DEPOSIT_NO_AGREEMENT = "pas d'accord de dépôt actif";
export const DEPOSIT_NO_PRICE = "pas de prix saisi";

/** Why a depositor pair cannot be sold, in words; empty when both conditions hold. */
export function depositSaleBlockers(facts: DepositSaleFacts | null | undefined): string[] {
  const out: string[] = [];
  if (!facts?.agreementActive) out.push(DEPOSIT_NO_AGREEMENT);
  if (!facts?.hasPrice) out.push(DEPOSIT_NO_PRICE);
  return out;
}

/** Build the facts from a raw SQL row (booleans, or null when the join found nothing). */
export function depositSaleFactsFromRow(r: { agreementActive?: unknown; hasPrice?: unknown } | null | undefined): DepositSaleFacts {
  return { agreementActive: r?.agreementActive === true, hasPrice: r?.hasPrice === true };
}
