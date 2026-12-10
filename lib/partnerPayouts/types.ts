/** Shared types of the depositor payouts module. Amounts are integer rappen (CHF), never floats. */

export type LedgerKind = "SALE" | "COMMISSION" | "FEE" | "RETURN_REVERSAL" | "ADJUSTMENT" | "PAYOUT" | "PAYOUT_REVERSAL";

/** The kinds that earn or cost money for the depositor and are swept into a payout. */
export const EARNING_KINDS: readonly LedgerKind[] = ["SALE", "COMMISSION", "FEE", "RETURN_REVERSAL", "ADJUSTMENT"];

export type PayoutFrequency = "WEEKLY" | "BIWEEKLY" | "MONTHLY";
export type PriceBasis = "EX_VAT" | "INC_VAT";
export type PayoutStatus = "DRAFT" | "APPROVED" | "SENT" | "PAID" | "FAILED" | "CANCELLED";

/** The terms of one agreement version, in integers. This is what a sale freezes. */
export type AgreementTerms = {
  id: string;
  version: number;
  currency: string;
  /** Commission in basis points of the sale price (1000 = 10 %). */
  commissionPercentBp: number;
  /** Where the percentage came from: the agreement, or the owner default when it did not say. */
  commissionPercentSource: "AGREEMENT" | "DEFAULT";
  /** Fixed part of the commission per pair, rappen. */
  commissionFixedRappen: number;
  /** Floor of the commission per pair, rappen. */
  commissionMinRappen: number;
  /** Handling fee per pair, rappen (FEE entry). */
  handlingFeeRappen: number;
  returnWindowDays: number;
  minPayoutRappen: number;
  payoutFrequency: PayoutFrequency;
  refundFeesOnReturn: boolean;
  priceBasis: PriceBasis;
  /** VAT on commission and fees, basis points (0 = none). */
  commissionVatRateBp: number;
};

export type NewLedgerEntry = {
  partnerId: string;
  kind: LedgerKind;
  amountRappen: number;
  currency: "CHF";
  unitId: string | null;
  saleAllocationId: string | null;
  orderRef: string | null;
  channel: string | null;
  productName: string | null;
  sizeLabel: string | null;
  labelCode: string | null;
  salePriceRappen: number | null;
  agreementId: string | null;
  agreementVersion: number | null;
  termsSnapshot: Record<string, unknown> | null;
  relatedEntryId: string | null;
  occurredAt: Date;
  availableAt: Date;
  idempotencyKey: string;
  createdBy: string;
  note: string | null;
};

export type LedgerEntryRow = NewLedgerEntry & { id: string; createdAt: Date };

/** What the settlement needs to know about one shipped allocation of a depositor's pair. */
export type SaleFacts = {
  allocationId: string;
  partnerId: string;
  unitId: string;
  orderRef: string;
  channel: string;
  productName: string | null;
  sizeLabel: string | null;
  labelCode: string | null;
  shippedAt: Date;
  /** What the depositor asked for this pair, rappen, as frozen when the pair was reserved. */
  salePriceRappen: number | null;
  /** Pair priced by a seller net only (no public price): nothing is deducted. */
  sellerNetOnly: boolean;
  currency: string;
};

export const SYSTEM_ACTOR = "system:partner-payouts";
