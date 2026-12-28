import { describe, expect, it } from "vitest";
import { decathlonLineRefundedNet, decathlonMiraklSellerPayoutLineTotal } from "@/decathlon/orders/miraklLinePayout";
import { buildPayoutLedger, expectedNet, payoutProblems, payoutSummary, type MiraklTransaction } from "../ledger";

const SINCE = "2026-12-28T00:00:00Z";
const NOW = new Date("2027-02-01T00:00:00Z");
const order = { order: { id: "CH1-A" }, order_line: { id: "CH1-A-1" } };
const t = (type: string, amount: number, date_created = "2026-12-30T10:00:00Z", entities: any = order): MiraklTransaction => ({ type, amount, date_created, entities, payment_state: "PAYABLE" });
/** A real sale at 118.67 CHF, as Mirakl wrote it. */
const sale = (commission = -20.17) => [t("ORDER_AMOUNT", 109.78), t("ORDER_AMOUNT_TAX", 8.89), t("OPERATOR_REMITTED_ORDER_AMOUNT_TAX", -8.89), t("COMMISSION_FEE", commission), t("COMMISSION_VAT", 0)];
const refund = (back = 20.17) => ["REFUND_ORDER_AMOUNT:-109.78", "REFUND_ORDER_AMOUNT_TAX:-8.89", "OPERATOR_REMITTED_REFUND_ORDER_AMOUNT_TAX:8.89", `REFUND_COMMISSION_FEE:${back}`].map((x) => t(x.split(":")[0], Number(x.split(":")[1]), "2027-01-05T10:00:00Z"));
const problems = (log: MiraklTransaction[], over: Partial<Parameters<typeof payoutProblems>[0]> = {}) => payoutProblems({ ledger: buildPayoutLedger(log), returns: [], shipments: [{ lineId: "CH1-A-1", shipped: true }], since: SINCE, now: NOW, ...over });

describe("the money Decathlon owes", () => {
  it("a sale brings the price less commission and VAT, nothing to say", () => {
    const l = buildPayoutLedger(sale());
    expect(l.lines).toMatchObject([{ orderId: "CH1-A", price: 118.67, commission: 20.17, vat: 8.89, net: 89.61, refunded: 0 }]);
    expect(expectedNet(l.lines[0])).toBeCloseTo(89.61, 2);
    expect(problems(sale())).toEqual([]);
    expect(payoutSummary(l, new Date("2027-01-10T00:00:00Z"))).toMatchObject({ sales: 1, salesChf: 118.67, netChf: 89.61 });
  });

  it("a returned pair brings zero, and is no problem once it is back", () => {
    const log = [...sale(), ...refund()];
    expect(buildPayoutLedger(log).lines[0].net).toBe(0);
    expect(problems(log, { returns: [{ orderId: "CH1-A", lineId: "CH1-A-1", checkedAt: "2027-01-05T09:00:00Z", checkedOk: true, completed: true }] })).toEqual([]);
  });

  it("sees a dearer commission, and one not given back on a refund", () => {
    expect(problems(sale(-23.73))).toMatchObject([{ kind: "AMOUNT", ref: "CH1-A", chf: 3.56 }]);
    expect(problems([...sale(), ...refund(0)], { returns: [{ orderId: "CH1-A", lineId: null, checkedAt: "2027-01-05T09:00:00Z", checkedOk: true, completed: true }] })).toMatchObject([{ kind: "AMOUNT", chf: 20.17 }]);
  });

  it("claims a pair refunded but never seen again, after three weeks, only if it had left", () => {
    const log = [...sale(), ...refund()];
    expect(problems(log)).toMatchObject([{ kind: "REFUND_WITHOUT_PAIR", chf: 118.67 }]);
    expect(problems(log, { now: new Date("2027-01-15T00:00:00Z") })).toEqual([]);
    expect(problems(log, { shipments: [{ lineId: "CH1-A-1", shipped: false }] })).toEqual([]);
  });

  it("says when a pair is back and the customer still waits", () => {
    const back = { orderId: "CH1-A", lineId: "CH1-A-1", checkedAt: "2027-01-05T09:00:00Z", checkedOk: true };
    expect(problems(sale(), { returns: [{ ...back, completed: false }] })).toMatchObject([{ kind: "NOT_REFUNDED" }]);
    // Closed on both sides, yet the money never moved.
    expect(problems(sale(), { returns: [{ ...back, completed: true }] })).toMatchObject([{ kind: "NOT_REFUNDED" }]);
    expect(problems(sale(), { returns: [{ ...back, checkedOk: false, completed: false }] })).toEqual([]);
  });

  it("knows the monthly fees and the transfers, reports any new kind of fee and a debt", () => {
    const none = {};
    const log = [
      { ...t("SUBSCRIPTION_FEE", -70, "2027-01-10T00:00:00Z", none), balance: -150 },
      t("MANUAL_INVOICE", -93, "2027-01-05T00:00:00Z", none),
      { ...t("PAYMENT", -500, "2027-01-20T00:00:00Z", none), balance: -160 },
      t("ADVERTISING_FEE", -12, "2027-01-06T00:00:00Z", none),
      t("ADVERTISING_FEE", -12, "2026-11-06T00:00:00Z", none),
    ];
    const l = buildPayoutLedger(log);
    expect(l).toMatchObject({ feesChf: 163, balanceChf: -160, transfers: [{ chf: 500 }] });
    expect(problems(log).map((p) => [p.kind, p.chf])).toEqual([["BALANCE", 160], ["FEE_UNKNOWN", 12]]);
  });

  it("sales from before the reopening are settled history", () => {
    expect(problems(sale(-40).map((x) => ({ ...x, date_created: "2026-08-23T10:00:00Z" })))).toEqual([]);
  });
});

it("the orders page counts a refunded line for what it really brought", () => {
  const raw = {
    total_price: 118.67,
    total_commission: 20.17,
    taxes: [{ amount: 8.89 }],
    refunds: [{ amount: 118.67, shipping_amount: 0, commission_total_amount: 20.17, taxes: [{ amount: 8.89 }], shipping_taxes: [{ amount: 0 }] }],
  };
  expect(decathlonMiraklSellerPayoutLineTotal(raw)! - decathlonLineRefundedNet(raw)).toBeCloseTo(0, 5);
  expect(decathlonLineRefundedNet({ ...raw, refunds: [] })).toBe(0);
  expect(decathlonLineRefundedNet(null)).toBe(0);
});
