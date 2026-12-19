import { describe, expect, it } from "vitest";
import { RETURN_FEE_POLICY, daysSinceDelivery, feePolicyFor, isEuCountry, isVoluntaryReturnReason, lastReturnDay, quoteReturnRefund, roundMoney, splitStoreCredit, swissDay } from "./returnFees";

const quote = (over: Partial<Parameters<typeof quoteReturnRefund>[0]> = {}) =>
  quoteReturnRefund({ items: [{ unitPrice: 150, quantity: 1 }], deliveredAt: "2026-12-01T10:00:00Z", requestedAt: "2026-12-05T10:00:00Z", countryCode: "CH", currency: "CHF", ...over });

describe("the fee policy of one file", () => {
  it("a voluntary return keeps the rule, our fault drops the fee, an undelivered parcel drops fee and bonus", () => {
    expect(feePolicyFor({ reasonCode: "SIZE_CHANGE" })).toEqual(RETURN_FEE_POLICY);
    expect(feePolicyFor({ reasonCode: "DEFECTIVE_ITEM" })).toEqual({ ...RETURN_FEE_POLICY, cardFeePercent: 0 });
    expect(feePolicyFor({ reasonCode: "wrong item" })).toMatchObject({ cardFeePercent: 0, storeCreditBonusPercent: 5 });
    expect(feePolicyFor({ reasonCode: "UNDELIVERABLE", undeliverable: true })).toMatchObject({ cardFeePercent: 0, storeCreditBonusPercent: 0 });
    expect(feePolicyFor({ reasonCode: "SIZE_CHANGE", undeliverable: true })).toMatchObject({ cardFeePercent: 0, storeCreditBonusPercent: 0 });
    expect(quote({ policy: feePolicyFor({ reasonCode: "DEFECTIVE_ITEM" }) })).toMatchObject({ card: { amount: 150, fee: 0 }, storeCredit: { amount: 157.5 } });
  });
});

describe("the 14-day window", () => {
  it("day 14 is still in time, day 15 is not", () => {
    expect(quote({ requestedAt: "2026-12-15T10:00:00Z" })).toMatchObject({ days: 14, withinWindow: true, lastDay: "2026-12-15" });
    expect(quote({ requestedAt: "2026-12-16T10:00:00Z" })).toMatchObject({ days: 15, withinWindow: false });
  });
  it("counts days on the Swiss calendar, not in 24-hour blocks", () => {
    // Delivered the 1st at 23:30 in Lausanne (22:30 UTC), asked the 15th at 08:00: 14 days, in time.
    expect(daysSinceDelivery("2026-12-01T22:30:00Z", "2026-12-15T07:00:00Z")).toBe(14);
    // 23:30 UTC on the 15th is already the 16th in Lausanne: day 15, too late.
    expect(daysSinceDelivery("2026-12-01T10:00:00Z", "2026-12-15T23:30:00Z")).toBe(15);
    // Summer time: 22:30 UTC on 30 June is 1 July 00:30 in Lausanne.
    expect(daysSinceDelivery("2026-06-30T22:30:00Z", "2026-07-15T12:00:00Z")).toBe(14);
  });
  it("a request before the estimated delivery is day 0, an unknown delivery is not checked", () => {
    expect(daysSinceDelivery("2026-12-04T10:00:00Z", "2026-12-02T10:00:00Z")).toBe(0);
    expect(quote({ deliveredAt: null })).toMatchObject({ days: null, withinWindow: true, lastDay: null });
    expect(daysSinceDelivery("not a date", "2026-12-02T10:00:00Z")).toBeNull();
  });
  it("gives the last day to ask", () => {
    expect(lastReturnDay("2026-12-20T09:00:00Z")).toBe("2027-01-03");
    expect(swissDay(lastReturnDay("2026-12-20T09:00:00Z"))).toBe("03.01.2027");
    expect(swissDay(null)).toBe("");
  });
});

describe("card −5 %, store credit +5 %", () => {
  it("in Switzerland, the card loses 5 % and store credit gains 5 %", () => {
    const q = quote();
    expect(q.gross).toBe(150);
    expect(q.eu).toBe(false);
    expect(q.card).toEqual({ amount: 142.5, fee: 7.5, feePercent: 5 });
    expect(q.storeCredit).toEqual({ amount: 157.5, bonus: 7.5, bonusPercent: 5 });
  });
  it("in the EU the card gets everything back, store credit keeps its bonus", () => {
    const q = quote({ countryCode: "FR" });
    expect(q.eu).toBe(true);
    expect(q.card).toEqual({ amount: 150, fee: 0, feePercent: 0 });
    expect(q.storeCredit.amount).toBe(157.5);
    expect(quote({ countryCode: "de" }).card.fee).toBe(0);
    expect(quote({ countryCode: "FR", policy: { ...RETURN_FEE_POLICY, euStoreCreditBonus: false } }).storeCredit).toEqual({ amount: 150, bonus: 0, bonusPercent: 0 });
  });
  it("Switzerland, Liechtenstein and an unknown country pay the fee", () => {
    for (const country of ["CH", "LI", "NO", "GB", null, ""]) expect(quote({ countryCode: country }).card.amount, String(country)).toBe(142.5);
    expect(isEuCountry("AT")).toBe(true);
    expect(isEuCountry(" it ")).toBe(true);
    expect(isEuCountry("CH")).toBe(false);
  });
  it("the window does not change the amounts: it decides who may say yes", () => {
    const late = quote({ requestedAt: "2026-12-20T10:00:00Z" });
    expect(late.withinWindow).toBe(false);
    expect(late.card.amount).toBe(142.5);
  });
});

describe("partial returns", () => {
  it("counts only the units sent back", () => {
    expect(quote({ items: [{ unitPrice: 120, quantity: 1 }] }).gross).toBe(120);
    const two = quote({ items: [{ unitPrice: 99.9, quantity: 1 }, { unitPrice: 149.9, quantity: 1 }] });
    expect(two.gross).toBe(249.8);
    expect(two.card.amount).toBe(237.3); // 237.31 → 237.30
    expect(two.storeCredit.amount).toBe(262.3); // 262.29 → 262.30
  });
  it("adds several units of the same article without float noise", () => {
    expect(quote({ items: [{ unitPrice: 49.9, quantity: 3 }] }).gross).toBe(149.7);
  });
  it("ignores empty lines and gives zero when nothing is sent back", () => {
    expect(quote({ items: [{ unitPrice: 150, quantity: 0 }, { unitPrice: -5, quantity: 1 }, { unitPrice: Number.NaN, quantity: 1 }] })).toMatchObject({ gross: 0, card: { amount: 0, fee: 0 }, storeCredit: { amount: 0, bonus: 0 } });
    expect(quote({ items: [] }).card.amount).toBe(0);
  });
});

describe("rounding to 0.05 CHF", () => {
  it("rounds the amount that carries a fee or a bonus, to the nearest 5 centimes", () => {
    const q = quote({ items: [{ unitPrice: 149.9, quantity: 1 }] });
    expect(q.card.amount).toBe(142.4); // 142.405
    expect(q.card.fee).toBe(7.5);
    expect(q.storeCredit.amount).toBe(157.4); // 157.395
    const odd = quote({ items: [{ unitPrice: 149.99, quantity: 1 }] });
    expect(odd.card.amount).toBe(142.5); // 142.4905
    expect(odd.card.fee).toBe(7.49);
    expect(odd.storeCredit.amount).toBe(157.5); // 157.4895
  });
  it("a half goes up, to the customer", () => {
    expect(quote({ items: [{ unitPrice: 129.5, quantity: 1 }] }).card.amount).toBe(123.05); // 123.025
    expect(roundMoney(142.425)).toBe(142.45);
    expect(roundMoney(142.42)).toBe(142.4);
    expect(roundMoney(0.024)).toBe(0);
  });
  it("leaves a full refund exact, never rounds above what was paid", () => {
    expect(quote({ countryCode: "FR", items: [{ unitPrice: 149.99, quantity: 1 }] }).card.amount).toBe(149.99);
    expect(quote({ items: [{ unitPrice: 0.1, quantity: 1 }] }).card.amount).toBeLessThanOrEqual(0.1);
  });
  it("other currencies round to the cent", () => {
    expect(quote({ currency: "EUR", items: [{ unitPrice: 149.99, quantity: 1 }] }).card.amount).toBe(142.49);
    expect(roundMoney(142.4905, "EUR")).toBe(142.49);
  });
});

describe("voluntary or our fault", () => {
  it("a change of mind or a size is voluntary; a defect or a wrong article is not", () => {
    for (const code of ["SIZE_CHANGE", "CHANGE_OF_MIND", "WRONG_SIZE", "OTHER", "size-too-small", null]) expect(isVoluntaryReturnReason(code), String(code)).toBe(true);
    for (const code of ["DEFECTIVE_ITEM", "WRONG_ITEM_RECEIVED", "NON_CONFORMITY", "DAMAGED", "WRONG_ITEM", "defective", "not-as-described"]) expect(isVoluntaryReturnReason(code), code).toBe(false);
  });
});

describe("store credit, as Shopify takes it", () => {
  it("the return refunds what was paid, the bonus is credited apart", () => {
    expect(splitStoreCredit(157.5, 150)).toEqual({ refund: 150, bonus: 7.5 });
    // 149.90 + 5 % = 157.395, rounded to 157.40: the bonus is what is left above the paid price.
    const q = quote({ items: [{ unitPrice: 149.9, quantity: 1 }] });
    expect(splitStoreCredit(q.storeCredit.amount, q.gross)).toEqual({ refund: 149.9, bonus: 7.5 });
  });
  it("Théo's cap shrinks the bonus first, then the refund; nothing is ever negative", () => {
    expect(splitStoreCredit(155, 150)).toEqual({ refund: 150, bonus: 5 });
    expect(splitStoreCredit(100, 150)).toEqual({ refund: 100, bonus: 0 });
    expect(splitStoreCredit(150, 150)).toEqual({ refund: 150, bonus: 0 });
    expect(splitStoreCredit(0, 150)).toEqual({ refund: 0, bonus: 0 });
  });
});
