import { describe, expect, it } from "vitest";
import {
  availableAtFor,
  balanceBuckets,
  commissionFor,
  computeReversalEntries,
  computeSaleEntries,
  ledgerBalance,
  returnKey,
  saleKey,
  settlementAction,
} from "../engine";
import { DAY, MemoryLedger, T0, facts, terms } from "./fixtures";

function sale(f = facts(), t = terms()) {
  const r = computeSaleEntries(f, t);
  if (!r.ok) throw new Error(`unexpected skip ${r.reason}`);
  return r.entries;
}

describe("settlement engine: a sale", () => {
  it("writes SALE +price and COMMISSION -10 % under the owner default", () => {
    const e = sale();
    expect(e.map((x) => [x.kind, x.amountRappen])).toEqual([
      ["SALE", 15000],
      ["COMMISSION", -1500],
    ]);
    expect(ledgerBalance(e)).toBe(13500);
  });

  it("keys every entry by allocation and kind", () => {
    const e = sale(facts(), terms({ handlingFeeRappen: 100 }));
    expect(e.map((x) => x.idempotencyKey)).toEqual([saleKey("al1", "SALE"), saleKey("al1", "COMMISSION"), saleKey("al1", "FEE")]);
    expect(saleKey("al1", "SALE")).toBe("sale:al1:SALE");
    expect(returnKey("al1", "COMMISSION")).toBe("return:al1:COMMISSION");
  });

  it("adds the fixed part and respects the per-pair minimum commission", () => {
    expect(commissionFor(15000, terms({ commissionPercentBp: 1500, commissionFixedRappen: 200 }))).toBe(2450);
    // 10 % of CHF 40 = 4.00, floor CHF 6.00
    expect(commissionFor(4000, terms({ commissionMinRappen: 600 }))).toBe(600);
    // the commission never exceeds the price
    expect(commissionFor(300, terms({ commissionMinRappen: 600 }))).toBe(300);
  });

  it("adds the handling fee as its own FEE entry, and VAT on both when the agreement says so", () => {
    const e = sale(facts(), terms({ handlingFeeRappen: 500, commissionVatRateBp: 810 }));
    const by = Object.fromEntries(e.map((x) => [x.kind, x.amountRappen]));
    expect(by.COMMISSION).toBe(-(1500 + 122)); // 1500 + 8.1 % = 1621.5 -> 122 VAT (half up)
    expect(by.FEE).toBe(-(500 + 41));
  });

  it("pays a seller-net pair its net and deducts nothing", () => {
    const e = sale(facts({ salePriceRappen: 12000, sellerNetOnly: true }));
    expect(e.map((x) => [x.kind, x.amountRappen])).toEqual([["SALE", 12000]]);
  });

  it("makes the money payable after the return window of the frozen terms", () => {
    const e = sale(facts(), terms({ returnWindowDays: 21 }));
    expect(e[0].availableAt.getTime()).toBe(T0.getTime() + 21 * DAY);
    expect(availableAtFor(T0, 14).getTime()).toBe(T0.getTime() + 14 * DAY);
    expect(availableAtFor(T0, -3).getTime()).toBe(T0.getTime());
  });

  it("freezes the agreement version and its terms in each entry", () => {
    const e = sale(facts(), terms({ version: 3, commissionPercentBp: 1200 }));
    for (const x of e) {
      expect(x.agreementId).toBe("agr1");
      expect(x.agreementVersion).toBe(3);
      expect(x.termsSnapshot).toMatchObject({ agreementVersion: 3, commissionPercentBp: 1200, returnWindowDays: 14 });
    }
  });

  it("keeps an old sale on the old version when the agreement changes afterwards", () => {
    const ledger = new MemoryLedger();
    ledger.insert(sale(facts({ allocationId: "old" }), terms({ version: 1, commissionPercentBp: 2000 })));
    // v2 is 5 %: a later sale uses it, the earlier one is untouched
    ledger.insert(sale(facts({ allocationId: "new" }), terms({ version: 2, commissionPercentBp: 500 })));
    expect(ledger.forAllocation("old").find((r) => r.kind === "COMMISSION")?.amountRappen).toBe(-3000);
    expect(ledger.forAllocation("old")[0].agreementVersion).toBe(1);
    expect(ledger.forAllocation("new").find((r) => r.kind === "COMMISSION")?.amountRappen).toBe(-750);
    expect(ledger.forAllocation("new")[0].agreementVersion).toBe(2);
  });

  it("skips without writing anything: no agreement, no price, bad price, other currency", () => {
    expect(computeSaleEntries(facts(), null)).toMatchObject({ ok: false, reason: "NO_AGREEMENT" });
    expect(computeSaleEntries(facts({ salePriceRappen: null }), terms())).toMatchObject({ ok: false, reason: "NO_PRICE" });
    expect(computeSaleEntries(facts({ salePriceRappen: 0 }), terms())).toMatchObject({ ok: false, reason: "BAD_PRICE" });
    expect(computeSaleEntries(facts({ salePriceRappen: -5 }), terms())).toMatchObject({ ok: false, reason: "BAD_PRICE" });
    expect(computeSaleEntries(facts({ currency: "EUR" }), terms())).toMatchObject({ ok: false, reason: "CURRENCY" });
  });

  it("is idempotent: running it twice writes nothing the second time", () => {
    const ledger = new MemoryLedger();
    expect(ledger.insert(sale(facts(), terms({ handlingFeeRappen: 100 })))).toBe(3);
    expect(ledger.insert(sale(facts(), terms({ handlingFeeRappen: 100 })))).toBe(0);
    expect(ledger.rows).toHaveLength(3);
    expect(ledger.balance()).toBe(15000 - 1500 - 100);
  });

  it("only integers come out", () => {
    for (const price of [1, 7, 995, 12345, 99999]) {
      for (const e of sale(facts({ salePriceRappen: price }), terms({ commissionPercentBp: 1234, commissionVatRateBp: 810 }))) {
        expect(Number.isInteger(e.amountRappen)).toBe(true);
      }
    }
  });
});

describe("settlement engine: returns", () => {
  const original = () => {
    const ledger = new MemoryLedger();
    ledger.insert(sale(facts(), terms({ handlingFeeRappen: 100 })));
    return ledger;
  };
  const reverse = (ledger: MemoryLedger, locked: string[], now: Date, refund = false) =>
    computeReversalEntries({
      allocationId: "al1",
      originals: ledger.forAllocation("al1"),
      lockedIds: new Set(locked),
      returnedAt: new Date(T0.getTime() + 3 * DAY),
      now,
      returnKind: "CUSTOMER_RETURN",
    });

  it("a return inside the window nets to zero on the same availability date", () => {
    const ledger = original();
    const rev = reverse(ledger, [], new Date(T0.getTime() + 3 * DAY));
    ledger.insert(rev);
    // everything cancels except the handling fee, which the frozen terms keep
    expect(ledger.balance()).toBe(-100);
    const reversalSale = rev.find((r) => r.termsSnapshot?.reverses === "SALE")!;
    expect(reversalSale.amountRappen).toBe(-15000);
    expect(reversalSale.availableAt.getTime()).toBe(T0.getTime() + 14 * DAY); // same payout as the original
    expect(rev.find((r) => r.termsSnapshot?.reverses === "COMMISSION")?.amountRappen).toBe(1500);
    expect(reversalSale.relatedEntryId).not.toBeNull();
  });

  it("gives back the handling fee only when the frozen terms say so", () => {
    const kept = reverse(original(), [], T0);
    expect(kept.some((r) => r.termsSnapshot?.reverses === "FEE")).toBe(false);

    const ledger = new MemoryLedger();
    ledger.insert(sale(facts(), terms({ handlingFeeRappen: 100, refundFeesOnReturn: true })));
    const rev = reverse(ledger, [], T0);
    expect(rev.find((r) => r.termsSnapshot?.reverses === "FEE")?.amountRappen).toBe(100);
  });

  it("a return after the payout is a negative amount available now, netted against the next payout", () => {
    const ledger = original();
    const lockedIds = ledger.forAllocation("al1").map((r) => r.id);
    const now = new Date(T0.getTime() + 20 * DAY);
    const rev = reverse(ledger, lockedIds, now);
    expect(rev.every((r) => r.availableAt.getTime() === now.getTime())).toBe(true);
    ledger.insert(rev, now);
    const reversal = ledger.rows.find((r) => r.kind === "RETURN_REVERSAL" && r.termsSnapshot?.reverses === "SALE")!;
    expect(reversal.amountRappen).toBe(-15000);
    // the original (SALE + COMMISSION + FEE = 13400) already left in a payout
    ledger.rows.push({ ...ledger.rows[0], id: "pay", kind: "PAYOUT", amountRappen: -13400, saleAllocationId: null, idempotencyKey: "payout:x", createdAt: now });
    expect(ledger.balance("pA")).toBe(-13500); // the depositor is now in debt, nothing is claimed from the bank
    // a later sale of 20000 (net 18000) absorbs it: the next payout is 18000 - 13500
    ledger.insert(sale(facts({ allocationId: "al2", salePriceRappen: 20000 })), now);
    expect(ledger.balance("pA")).toBe(-13500 + 18000);
  });

  it("is idempotent: the reversal keys are fixed per allocation and kind", () => {
    const ledger = original();
    const rev = reverse(ledger, [], T0);
    expect(ledger.insert(rev)).toBe(rev.length);
    expect(ledger.insert(reverse(ledger, [], T0))).toBe(0);
  });

  it("ignores entries that are not sale entries", () => {
    const rev = computeReversalEntries({
      allocationId: "al1",
      originals: [{ id: "x", partnerId: "pA", kind: "ADJUSTMENT", amountRappen: 500, unitId: null, saleAllocationId: "al1", orderRef: null, channel: null, productName: null, sizeLabel: null, labelCode: null, salePriceRappen: null, agreementId: null, agreementVersion: null, termsSnapshot: null, availableAt: T0 }],
      lockedIds: new Set(),
      returnedAt: T0,
      now: T0,
      returnKind: null,
    });
    expect(rev).toEqual([]);
  });
});

describe("settlement action and buckets", () => {
  it("decides from the state of the allocation", () => {
    expect(settlementAction({ status: "SHIPPED", returnedAt: null, shipmentCancelledAt: null })).toBe("SETTLE");
    expect(settlementAction({ status: "SHIPPED", returnedAt: "2026-12-05T10:00:00Z", shipmentCancelledAt: null })).toBe("REVERSE");
    expect(settlementAction({ status: "SHIPPED", returnedAt: null, shipmentCancelledAt: "2026-12-05T10:00:00Z" })).toBe("REVERSE");
    expect(settlementAction({ status: "ACTIVE", returnedAt: null, shipmentCancelledAt: null })).toBe("NONE");
    expect(settlementAction({ status: "RELEASED", returnedAt: null, shipmentCancelledAt: null })).toBe("NONE");
  });

  it("splits what is owed into window, available and drafted; the payout bookkeeping stays out", () => {
    const now = new Date("2026-12-20T00:00:00Z");
    const b = balanceBuckets(
      [
        { kind: "SALE", amountRappen: 10000, availableAt: new Date("2026-12-25T00:00:00Z"), payoutStatus: null },
        { kind: "SALE", amountRappen: 7000, availableAt: new Date("2026-12-10T00:00:00Z"), payoutStatus: null },
        { kind: "COMMISSION", amountRappen: -700, availableAt: new Date("2026-12-10T00:00:00Z"), payoutStatus: null },
        { kind: "SALE", amountRappen: 5000, availableAt: new Date("2026-12-01T00:00:00Z"), payoutStatus: "DRAFT" },
        { kind: "SALE", amountRappen: 9000, availableAt: new Date("2026-12-01T00:00:00Z"), payoutStatus: "PAID" },
        { kind: "PAYOUT", amountRappen: -9000, availableAt: now, payoutStatus: null },
      ],
      now
    );
    expect(b).toEqual({ inWindow: 10000, available: 6300, drafted: 5000, owed: 21300 });
  });
});
