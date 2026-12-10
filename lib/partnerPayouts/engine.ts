import { CURRENCY } from "./config";
import { assertRappen, percentOf } from "./money";
import {
  EARNING_KINDS,
  SYSTEM_ACTOR,
  type AgreementTerms,
  type LedgerEntryRow,
  type LedgerKind,
  type NewLedgerEntry,
  type SaleFacts,
} from "./types";

/**
 * Settlement engine. PURE: facts in, ledger entries out. No database, no clock (the caller passes the dates),
 * no float: every amount is an integer number of rappen and every percentage is in basis points.
 *
 * A pair sold for a depositor writes up to three entries when its parcel leaves:
 *   SALE        +price                      what the depositor asked for the pair
 *   COMMISSION  −(percent + fixed, floor)   the terms of the agreement version ACTIVE at sale time (frozen in the entry)
 *   FEE         −handling fee               per pair
 * Each key is `sale:<allocationId>:<KIND>`: running the engine twice writes nothing the second time.
 * A returned pair writes RETURN_REVERSAL entries that cancel them (`return:<allocationId>:<KIND>`).
 */

const DAY_MS = 86_400_000;

export type SaleSkipReason = "NO_AGREEMENT" | "NO_PRICE" | "BAD_PRICE" | "CURRENCY";
export type SaleResult = { ok: true; entries: NewLedgerEntry[] } | { ok: false; reason: SaleSkipReason; detail: string };

export const saleKey = (allocationId: string, kind: "SALE" | "COMMISSION" | "FEE") => `sale:${allocationId}:${kind}`;
export const returnKey = (allocationId: string, kind: "SALE" | "COMMISSION" | "FEE") => `return:${allocationId}:${kind}`;

/** When the money of a sale becomes payable: the parcel left + the return window of the frozen terms. */
export function availableAtFor(shippedAt: Date, returnWindowDays: number): Date {
  return new Date(shippedAt.getTime() + Math.max(0, returnWindowDays) * DAY_MS);
}

/** The commission of one pair, in rappen, before VAT: percent + fixed, at least the floor, never more than the price. */
export function commissionFor(priceRappen: number, terms: Pick<AgreementTerms, "commissionPercentBp" | "commissionFixedRappen" | "commissionMinRappen">): number {
  const raw = percentOf(priceRappen, terms.commissionPercentBp) + terms.commissionFixedRappen;
  return Math.min(Math.max(raw, terms.commissionMinRappen), Math.max(priceRappen, 0));
}

/** Frozen copy of the terms a sale was computed with (kept in the entry: the statement can always be explained). */
export function snapshotTerms(terms: AgreementTerms, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agreementId: terms.id,
    agreementVersion: terms.version,
    commissionPercentBp: terms.commissionPercentBp,
    commissionPercentSource: terms.commissionPercentSource,
    commissionFixedRappen: terms.commissionFixedRappen,
    commissionMinRappen: terms.commissionMinRappen,
    handlingFeeRappen: terms.handlingFeeRappen,
    returnWindowDays: terms.returnWindowDays,
    refundFeesOnReturn: terms.refundFeesOnReturn,
    priceBasis: terms.priceBasis,
    commissionVatRateBp: terms.commissionVatRateBp,
    ...extra,
  };
}

export function computeSaleEntries(facts: SaleFacts, terms: AgreementTerms | null): SaleResult {
  if (!terms) return { ok: false, reason: "NO_AGREEMENT", detail: "Aucun accord de dépôt en vigueur à la date de la vente." };
  if (facts.currency !== CURRENCY || terms.currency !== CURRENCY) {
    return { ok: false, reason: "CURRENCY", detail: `Devise ${facts.currency}/${terms.currency} : seul le franc suisse est réglé.` };
  }
  if (facts.salePriceRappen === null) return { ok: false, reason: "NO_PRICE", detail: "Aucun prix validé sur la paire au moment de la réservation." };
  if (!Number.isSafeInteger(facts.salePriceRappen) || facts.salePriceRappen <= 0 || facts.salePriceRappen > 100_000_000) {
    return { ok: false, reason: "BAD_PRICE", detail: `Prix de vente hors limites (${facts.salePriceRappen}).` };
  }
  const price = facts.salePriceRappen;
  const availableAt = availableAtFor(facts.shippedAt, terms.returnWindowDays);
  const base = {
    partnerId: facts.partnerId,
    currency: CURRENCY,
    unitId: facts.unitId,
    saleAllocationId: facts.allocationId,
    orderRef: facts.orderRef,
    channel: facts.channel,
    productName: facts.productName,
    sizeLabel: facts.sizeLabel,
    labelCode: facts.labelCode,
    salePriceRappen: price,
    agreementId: terms.id,
    agreementVersion: terms.version,
    relatedEntryId: null,
    occurredAt: facts.shippedAt,
    availableAt,
    createdBy: SYSTEM_ACTOR,
    note: null,
  } as const;

  const entries: NewLedgerEntry[] = [
    { ...base, kind: "SALE", amountRappen: price, termsSnapshot: snapshotTerms(terms, { sellerNetOnly: facts.sellerNetOnly }), idempotencyKey: saleKey(facts.allocationId, "SALE") },
  ];
  // A pair priced by a seller net only already is what the depositor receives: nothing more is deducted.
  if (facts.sellerNetOnly) return { ok: true, entries };

  const commission = commissionFor(price, terms);
  const vatOnCommission = percentOf(commission, terms.commissionVatRateBp);
  if (commission + vatOnCommission > 0) {
    entries.push({
      ...base,
      kind: "COMMISSION",
      amountRappen: -(commission + vatOnCommission),
      termsSnapshot: snapshotTerms(terms, { commissionRappen: commission, vatRappen: vatOnCommission }),
      idempotencyKey: saleKey(facts.allocationId, "COMMISSION"),
    });
  }
  const handling = terms.handlingFeeRappen;
  const vatOnFee = percentOf(handling, terms.commissionVatRateBp);
  if (handling + vatOnFee > 0) {
    entries.push({
      ...base,
      kind: "FEE",
      amountRappen: -(handling + vatOnFee),
      termsSnapshot: snapshotTerms(terms, { feeRappen: handling, vatRappen: vatOnFee }),
      idempotencyKey: saleKey(facts.allocationId, "FEE"),
    });
  }
  for (const e of entries) assertRappen(e.amountRappen);
  return { ok: true, entries };
}

export type ReversalInput = {
  allocationId: string;
  /** SALE / COMMISSION / FEE entries already written for the allocation (other kinds are ignored). */
  originals: Pick<
    LedgerEntryRow,
    | "id" | "partnerId" | "kind" | "amountRappen" | "unitId" | "saleAllocationId" | "orderRef" | "channel" | "productName" | "sizeLabel"
    | "labelCode" | "salePriceRappen" | "agreementId" | "agreementVersion" | "termsSnapshot" | "availableAt"
  >[];
  /** Ids of the originals already swept into a payout (a line exists). */
  lockedIds: ReadonlySet<string>;
  returnedAt: Date;
  now: Date;
  returnKind: string | null;
};

/**
 * Entries that cancel a sale whose pair came back. An original not yet in a payout is cancelled on the date it
 * would have been paid (both end in the same payout and net to zero); one already paid out is cancelled today, as
 * a negative amount that nets against the next payout. Nothing is ever claimed back from the bank.
 * The handling fee is given back only when the terms frozen in the sale say so.
 */
export function computeReversalEntries(input: ReversalInput): NewLedgerEntry[] {
  const out: NewLedgerEntry[] = [];
  for (const o of input.originals) {
    if (o.kind !== "SALE" && o.kind !== "COMMISSION" && o.kind !== "FEE") continue;
    if (o.kind === "FEE" && o.termsSnapshot?.refundFeesOnReturn !== true) continue;
    out.push({
      partnerId: o.partnerId,
      kind: "RETURN_REVERSAL",
      amountRappen: -o.amountRappen,
      currency: CURRENCY,
      unitId: o.unitId,
      saleAllocationId: o.saleAllocationId,
      orderRef: o.orderRef,
      channel: o.channel,
      productName: o.productName,
      sizeLabel: o.sizeLabel,
      labelCode: o.labelCode,
      salePriceRappen: o.salePriceRappen,
      agreementId: o.agreementId,
      agreementVersion: o.agreementVersion,
      termsSnapshot: { ...(o.termsSnapshot ?? {}), reverses: o.kind, returnKind: input.returnKind },
      relatedEntryId: o.id,
      occurredAt: input.returnedAt,
      availableAt: input.lockedIds.has(o.id) ? input.now : o.availableAt,
      idempotencyKey: returnKey(input.allocationId, o.kind),
      createdBy: SYSTEM_ACTOR,
      note: o.kind === "FEE" ? "Retour : frais rendus" : "Retour de la paire",
    });
  }
  return out;
}

/** What the facts of an allocation call for. Pure decision, used by the loop and by the tests. */
export type AllocationState = {
  status: "ACTIVE" | "RELEASED" | "SHIPPED";
  returnedAt: string | null;
  shipmentCancelledAt: string | null;
};

export function settlementAction(a: AllocationState): "SETTLE" | "REVERSE" | "NONE" {
  if (a.returnedAt || a.shipmentCancelledAt) return "REVERSE";
  return a.status === "SHIPPED" ? "SETTLE" : "NONE";
}

/** Entries that count as money earned or lost on sales (swept into payouts), as opposed to PAYOUT bookkeeping. */
export function isEarning(kind: LedgerKind): boolean {
  return EARNING_KINDS.includes(kind);
}

/** Balance of a depositor = sum of his entries. */
export function ledgerBalance(entries: readonly { amountRappen: number }[]): number {
  let total = 0;
  for (const e of entries) total = assertRappen(total + e.amountRappen);
  return total;
}

export type BalanceBuckets = {
  /** Sold, parcel left, still inside the return window (not yet payable). */
  inWindow: number;
  /** Payable now, not yet in any payout. */
  available: number;
  /** In a DRAFT payout. */
  drafted: number;
  /** Total owed = inWindow + available + drafted = ledger balance (approved / sent payouts are already deducted). */
  owed: number;
};

/** Buckets of a depositor's entries. `payoutStatus` is the status of the payout holding the entry (null = none). */
export function balanceBuckets(
  entries: readonly { kind: LedgerKind; amountRappen: number; availableAt: Date; payoutStatus: string | null }[],
  now: Date
): BalanceBuckets {
  let inWindow = 0;
  let available = 0;
  let drafted = 0;
  for (const e of entries) {
    if (!isEarning(e.kind)) continue;
    if (e.payoutStatus === null) {
      if (e.availableAt.getTime() > now.getTime()) inWindow += e.amountRappen;
      else available += e.amountRappen;
    } else if (e.payoutStatus === "DRAFT") drafted += e.amountRappen;
  }
  return { inWindow, available, drafted, owed: inWindow + available + drafted };
}
