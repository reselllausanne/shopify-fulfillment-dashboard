import { describe, expect, it } from "vitest";
import { RETURN_FEE_POLICY, daysSinceDelivery, feePolicyFor, isEuCountry, isEuWithdrawal, isVoluntaryReturnReason, lastReturnDay, quoteReturnRefund, roundMoney, splitStoreCredit, swissDay, withdrawalReceivedAt } from "./returnFees";

const quote = (over: Partial<Parameters<typeof quoteReturnRefund>[0]> = {}) =>
  quoteReturnRefund({ items: [{ unitPrice: 150, quantity: 1 }], deliveredAt: "2026-12-01T10:00:00Z", requestedAt: "2026-12-05T10:00:00Z", countryCode: "CH", currency: "CHF", ...over });

describe("the fee policy of one file", () => {
  it("a voluntary return keeps the rule, our fault drops the fee, an undelivered parcel drops fee and bonus", () => {
    expect(feePolicyFor({ reasonCode: "SIZE_CHANGE" })).toEqual(RETURN_FEE_POLICY);
    expect(feePolicyFor({ reasonCode: "DEFECTIVE_ITEM" })).toEqual({ ...RETURN_FEE_POLICY, cardFeePercent: 0 });
    expect(feePolicyFor({ reasonCode: "wrong item" })).toMatchObject({ cardFeePercent: 0, storeCreditBonusFlat: 10 });
    expect(feePolicyFor({ reasonCode: "UNDELIVERABLE", undeliverable: true })).toMatchObject({ cardFeePercent: 0, storeCreditBonusPercent: 0, storeCreditBonusFlat: 0 });
    expect(feePolicyFor({ reasonCode: "SIZE_CHANGE", undeliverable: true })).toMatchObject({ cardFeePercent: 0, storeCreditBonusPercent: 0, storeCreditBonusFlat: 0 });
    expect(quote({ policy: feePolicyFor({ reasonCode: "DEFECTIVE_ITEM" }) })).toMatchObject({ card: { amount: 150, fee: 0 }, storeCredit: { amount: 160 } });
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

describe("card in full, store credit +10 CHF", () => {
  it("in Switzerland, the card gets everything back and store credit gains CHF 10", () => {
    const q = quote();
    expect(q.gross).toBe(150);
    expect(q.eu).toBe(false);
    expect(q.card).toEqual({ amount: 150, fee: 0, feePercent: 0 });
    expect(q.storeCredit).toEqual({ amount: 160, bonus: 10, bonusPercent: 0 });
  });
  it("in the EU the card gets everything back, store credit keeps its bonus", () => {
    const q = quote({ countryCode: "FR" });
    expect(q.eu).toBe(true);
    expect(q.card).toEqual({ amount: 150, fee: 0, feePercent: 0 });
    expect(q.storeCredit.amount).toBe(160);
    expect(quote({ countryCode: "de" }).card.fee).toBe(0);
    expect(quote({ countryCode: "FR", policy: { ...RETURN_FEE_POLICY, euStoreCreditBonus: false } }).storeCredit).toEqual({ amount: 150, bonus: 0, bonusPercent: 0 });
  });
  it("Switzerland, Liechtenstein and an unknown country get the full card amount", () => {
    for (const country of ["CH", "LI", "NO", "GB", null, ""]) expect(quote({ countryCode: country }).card.amount, String(country)).toBe(150);
    expect(isEuCountry("AT")).toBe(true);
    expect(isEuCountry(" it ")).toBe(true);
    expect(isEuCountry("CH")).toBe(false);
  });
  it("the window does not change the amounts: it decides who may say yes", () => {
    const late = quote({ requestedAt: "2026-12-20T10:00:00Z" });
    expect(late.withinWindow).toBe(false);
    expect(late.card.amount).toBe(150);
  });
});

describe("partial returns", () => {
  it("counts only the units sent back", () => {
    expect(quote({ items: [{ unitPrice: 120, quantity: 1 }] }).gross).toBe(120);
    const two = quote({ items: [{ unitPrice: 99.9, quantity: 1 }, { unitPrice: 149.9, quantity: 1 }] });
    expect(two.gross).toBe(249.8);
    expect(two.card.amount).toBe(249.8);
    expect(two.storeCredit.amount).toBe(259.8); // 249.80 + 10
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
  it("adds the flat bonus exactly, no rounding noise", () => {
    const q = quote({ items: [{ unitPrice: 149.9, quantity: 1 }] });
    expect(q.card.amount).toBe(149.9);
    expect(q.card.fee).toBe(0);
    expect(q.storeCredit.amount).toBe(159.9); // 149.90 + 10
    const odd = quote({ items: [{ unitPrice: 149.99, quantity: 1 }] });
    expect(odd.card.amount).toBe(149.99);
    expect(odd.card.fee).toBe(0);
    expect(odd.storeCredit.amount).toBe(159.99); // 149.99 + 10
  });
  it("a half goes up, to the customer", () => {
    expect(quote({ items: [{ unitPrice: 129.5, quantity: 1 }] }).card.amount).toBe(129.5);
    expect(roundMoney(142.425)).toBe(142.45);
    expect(roundMoney(142.42)).toBe(142.4);
    expect(roundMoney(0.024)).toBe(0);
  });
  it("leaves a full refund exact, never rounds above what was paid", () => {
    expect(quote({ countryCode: "FR", items: [{ unitPrice: 149.99, quantity: 1 }] }).card.amount).toBe(149.99);
    expect(quote({ items: [{ unitPrice: 0.1, quantity: 1 }] }).card.amount).toBeLessThanOrEqual(0.1);
  });
  it("other currencies round to the cent", () => {
    expect(quote({ currency: "EUR", items: [{ unitPrice: 149.99, quantity: 1 }] }).card.amount).toBe(149.99);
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
    expect(splitStoreCredit(160, 150)).toEqual({ refund: 150, bonus: 10 });
    // 149.90 + 10 = 159.90: the bonus is what is left above the paid price.
    const q = quote({ items: [{ unitPrice: 149.9, quantity: 1 }] });
    expect(splitStoreCredit(q.storeCredit.amount, q.gross)).toEqual({ refund: 149.9, bonus: 10 });
  });
  it("Théo's cap shrinks the bonus first, then the refund; nothing is ever negative", () => {
    expect(splitStoreCredit(155, 150)).toEqual({ refund: 150, bonus: 5 });
    expect(splitStoreCredit(100, 150)).toEqual({ refund: 100, bonus: 0 });
    expect(splitStoreCredit(150, 150)).toEqual({ refund: 150, bonus: 0 });
    expect(splitStoreCredit(0, 150)).toEqual({ refund: 0, bonus: 0 });
  });
});

describe("the EU withdrawal", () => {
  it("is a voluntary return for money back on an order delivered in the EU, nothing else", () => {
    expect(isEuWithdrawal({ countryCode: "DE", reasonCodes: ["SIZE_TOO_SMALL", "UNWANTED"] })).toBe(true);
    expect(isEuWithdrawal({ countryCode: "fr", reasonCodes: ["OTHER"] })).toBe(true);
    for (const country of ["CH", "LI", "GB", null]) expect(isEuWithdrawal({ countryCode: country, reasonCodes: ["UNWANTED"] }), String(country)).toBe(false);
    // A defect or a wrong article is a claim, even next to a voluntary line; an exchange is not a withdrawal.
    expect(isEuWithdrawal({ countryCode: "DE", reasonCodes: ["UNWANTED", "DEFECTIVE"] })).toBe(false);
    expect(isEuWithdrawal({ countryCode: "DE", reasonCodes: ["WRONG_ITEM"] })).toBe(false);
    expect(isEuWithdrawal({ countryCode: "DE", reasonCodes: ["SIZE_TOO_SMALL"], exchange: true })).toBe(false);
    expect(isEuWithdrawal({ countryCode: "DE", reasonCodes: [] })).toBe(false);
  });
  it("says when it reached us on the Swiss clock, with the time zone, winter and summer", () => {
    expect(withdrawalReceivedAt("2026-12-23T13:05:40Z", "fr")).toBe("le 23.12.2026 à 14:05 (heure suisse, UTC+1)");
    expect(withdrawalReceivedAt("2026-12-23T13:05:40Z", "de")).toBe("am 23.12.2026 um 14:05 Uhr (Schweizer Zeit, UTC+1)");
    expect(withdrawalReceivedAt(new Date("2026-12-23T23:30:00Z"), "en")).toBe("on 24.12.2026 at 00:30 (Swiss time, UTC+1)");
    expect(withdrawalReceivedAt("2026-07-01T22:30:00Z", "en")).toBe("on 02.07.2026 at 00:30 (Swiss time, UTC+2)");
    expect(withdrawalReceivedAt("not a date")).toBe("");
    expect(withdrawalReceivedAt(null)).toBe("");
  });
});

describe("store credit without the bonus (2026-12-26)", () => {
  it("gives back what was paid, and leaves the card as it is", () => {
    const quote = (creditBonus: boolean | null) => quoteReturnRefund({ items: [{ unitPrice: 176.4, quantity: 1 }], currency: "CHF", deliveredAt: "2026-12-20", requestedAt: "2026-12-22", countryCode: "CH", policy: feePolicyFor({ reasonCode: "STYLE", creditBonus }) });
    expect(quote(false).storeCredit).toEqual({ amount: 176.4, bonus: 0, bonusPercent: 0 });
    expect(quote(null).storeCredit.bonus).toBe(10);
    expect(quote(false).card.amount).toBe(quote(null).card.amount);
  });
});
