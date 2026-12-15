import { describe, expect, it } from "vitest";
import { returnStateOf, saleFactsFromAllocation, termsFromAgreement, type AgreementRow, type AllocationRow } from "../facts";

const alloc = (over: Partial<AllocationRow> = {}): AllocationRow => ({
  id: "al1",
  unitId: "u1",
  channel: "GALAXUS",
  orderRef: "G-1",
  status: "SHIPPED",
  terms: { ownerKind: "PARTNER", ownerPartnerId: "pA", priceAtAllocation: { currency: "CHF", publicPrice: "149.90", sellerNet: null, fees: null, agreementId: "agr1" } },
  shippedAt: "2026-12-01T10:00:00Z",
  ownerKind: "PARTNER",
  ownerPartnerId: "pA",
  labelCode: "WH-1",
  itemName: "Dunk Low",
  itemBrand: "Nike",
  sizeLabel: "42",
  ...over,
});

describe("saleFactsFromAllocation", () => {
  it("reads the price frozen at reservation, in rappen", () => {
    const f = saleFactsFromAllocation(alloc())!;
    expect(f.salePriceRappen).toBe(14990);
    expect(f.partnerId).toBe("pA");
    expect(f.sellerNetOnly).toBe(false);
    expect(f.productName).toBe("Nike Dunk Low");
    expect(f.currency).toBe("CHF");
  });

  it("is not a depositor sale when the pair was ours, or has not left", () => {
    expect(saleFactsFromAllocation(alloc({ terms: { ownerKind: "OWN", priceAtAllocation: { currency: "CHF", publicPrice: "10" } }, ownerKind: "OWN", ownerPartnerId: null }))).toBeNull();
    expect(saleFactsFromAllocation(alloc({ status: "ACTIVE" }))).toBeNull();
    expect(saleFactsFromAllocation(alloc({ shippedAt: null }))).toBeNull();
  });

  it("the owner frozen at reservation wins over the unit's current owner", () => {
    const f = saleFactsFromAllocation(alloc({ ownerPartnerId: "pB" }))!;
    expect(f.partnerId).toBe("pA");
  });

  it("a pair with only a seller net is paid that net and nothing is deducted", () => {
    const f = saleFactsFromAllocation(alloc({ terms: { ownerKind: "PARTNER", ownerPartnerId: "pA", priceAtAllocation: { currency: "CHF", publicPrice: null, sellerNet: "120.00" } } }))!;
    expect(f.salePriceRappen).toBe(12000);
    expect(f.sellerNetOnly).toBe(true);
  });

  it("no price at all: no amount (the sale is listed as unsettled)", () => {
    const f = saleFactsFromAllocation(alloc({ terms: { ownerKind: "PARTNER", ownerPartnerId: "pA" } }))!;
    expect(f.salePriceRappen).toBeNull();
  });

  it("a staff-set price replaces the missing one", () => {
    const f = saleFactsFromAllocation(alloc({ terms: { ownerKind: "PARTNER", ownerPartnerId: "pA" } }), { salePriceRappen: 8000 })!;
    expect(f.salePriceRappen).toBe(8000);
    expect(f.sellerNetOnly).toBe(false);
  });

  it("reads the return state written by returnUnitToStock / cancelShipment", () => {
    expect(returnStateOf({ terms: { returnedAt: "2026-12-05T10:00:00Z", returnKind: "RESTOCK" } })).toEqual({ returnedAt: "2026-12-05T10:00:00Z", shipmentCancelledAt: null, returnKind: "RESTOCK" });
    expect(returnStateOf({ terms: { shipmentCancelledAt: "2026-12-05T10:00:00Z" } }).returnKind).toBe("SHIPMENT_CANCELLED");
    expect(returnStateOf({ terms: null })).toEqual({ returnedAt: null, shipmentCancelledAt: null, returnKind: null });
  });
});

describe("termsFromAgreement", () => {
  const base: AgreementRow = {
    id: "agr1",
    version: 2,
    currency: "CHF",
    commissionRate: null,
    fixedFee: null,
    commissionMinRappen: null,
    handlingFeeRappen: null,
    returnWindowDays: null,
    minPayoutRappen: null,
    payoutFrequency: null,
    refundFeesOnReturn: null,
    priceBasis: null,
    commissionVatRateBp: null,
  };

  it("an agreement that says nothing gets the owner defaults: 10 %, 14 days, CHF 50, every two weeks", () => {
    const t = termsFromAgreement(base);
    expect(t).toMatchObject({
      commissionPercentBp: 1000,
      commissionPercentSource: "DEFAULT",
      commissionFixedRappen: 0,
      commissionMinRappen: 0,
      handlingFeeRappen: 0,
      returnWindowDays: 14,
      minPayoutRappen: 5000,
      payoutFrequency: "BIWEEKLY",
      refundFeesOnReturn: false,
      priceBasis: "INC_VAT",
      commissionVatRateBp: 0,
    });
  });

  it("reads the existing commission and fixed fee columns", () => {
    const t = termsFromAgreement({ ...base, commissionRate: "0.1500", fixedFee: "2.00", commissionMinRappen: 600, handlingFeeRappen: 100, returnWindowDays: 7, minPayoutRappen: 10000, payoutFrequency: "MONTHLY", refundFeesOnReturn: true, priceBasis: "EX_VAT", commissionVatRateBp: 810 });
    expect(t).toMatchObject({ commissionPercentBp: 1500, commissionPercentSource: "AGREEMENT", commissionFixedRappen: 200, commissionMinRappen: 600, handlingFeeRappen: 100, returnWindowDays: 7, minPayoutRappen: 10000, payoutFrequency: "MONTHLY", refundFeesOnReturn: true, priceBasis: "EX_VAT", commissionVatRateBp: 810 });
  });

  it("a 0 % commission is a real choice, not a missing one", () => {
    expect(termsFromAgreement({ ...base, commissionRate: "0.0000" })).toMatchObject({ commissionPercentBp: 0, commissionPercentSource: "AGREEMENT" });
  });

  it("falls back on an unknown frequency and never goes negative", () => {
    const t = termsFromAgreement({ ...base, payoutFrequency: "DAILY", commissionMinRappen: -5, handlingFeeRappen: -1, commissionVatRateBp: -3 });
    expect(t.payoutFrequency).toBe("BIWEEKLY");
    expect(t.commissionMinRappen).toBe(0);
    expect(t.handlingFeeRappen).toBe(0);
    expect(t.commissionVatRateBp).toBe(0);
  });
});
