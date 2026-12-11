import type { AgreementTerms, LedgerEntryRow, NewLedgerEntry, SaleFacts } from "../types";

export const T0 = new Date("2026-12-01T10:00:00Z");
export const DAY = 86_400_000;

export const terms = (over: Partial<AgreementTerms> = {}): AgreementTerms => ({
  id: "agr1",
  version: 1,
  currency: "CHF",
  commissionPercentBp: 1000,
  commissionPercentSource: "AGREEMENT",
  commissionFixedRappen: 0,
  commissionMinRappen: 0,
  handlingFeeRappen: 0,
  returnWindowDays: 14,
  minPayoutRappen: 5000,
  payoutFrequency: "BIWEEKLY",
  refundFeesOnReturn: false,
  priceBasis: "INC_VAT",
  commissionVatRateBp: 0,
  ...over,
});

export const facts = (over: Partial<SaleFacts> = {}): SaleFacts => ({
  allocationId: "al1",
  partnerId: "pA",
  unitId: "u1",
  orderRef: "#1001",
  channel: "SHOPIFY",
  productName: "Nike Dunk Low",
  sizeLabel: "42",
  labelCode: "WH-0001",
  shippedAt: T0,
  salePriceRappen: 15000,
  sellerNetOnly: false,
  currency: "CHF",
  ...over,
});

let seq = 0;
/** A tiny in-memory ledger with the same UNIQUE(idempotencyKey) rule as the table. */
export class MemoryLedger {
  rows: LedgerEntryRow[] = [];
  insert(entries: NewLedgerEntry[], at: Date = T0): number {
    let n = 0;
    for (const e of entries) {
      if (this.rows.some((r) => r.idempotencyKey === e.idempotencyKey)) continue;
      this.rows.push({ ...e, id: `e${++seq}`, createdAt: at });
      n++;
    }
    return n;
  }
  forAllocation(id: string) {
    return this.rows.filter((r) => r.saleAllocationId === id);
  }
  balance(partnerId?: string) {
    return this.rows.filter((r) => !partnerId || r.partnerId === partnerId).reduce((s, r) => s + r.amountRappen, 0);
  }
}
