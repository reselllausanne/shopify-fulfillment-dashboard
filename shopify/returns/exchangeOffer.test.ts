import { describe, expect, it } from "vitest";
import { EXCHANGE_OFFER_BELOW, costWords, customerPaysFrom, exchangeSplit, sayToCustomer, suggestedCustomerPays, typedCustomerPays, type PurchaseCost, worthGoat } from "./exchangeOffer";

describe("exchangeSplit", () => {
  it("offers a dearer size costing less than 20 more", () => {
    expect(exchangeSplit(8.2)).toEqual({ offered: 8.2, due: 0, credit: 0 });
    expect(exchangeSplit(19.99)).toEqual({ offered: 19.99, due: 0, credit: 0 });
  });

  it("bills 20 or more", () => {
    expect(EXCHANGE_OFFER_BELOW).toBe(20);
    expect(exchangeSplit(20)).toEqual({ offered: 0, due: 20, credit: 0 });
    expect(exchangeSplit(43.2)).toEqual({ offered: 0, due: 43.2, credit: 0 });
  });

  it("gives back a cheaper size, and nothing for the same price or an unknown one", () => {
    expect(exchangeSplit(-11.5)).toEqual({ offered: 0, due: 0, credit: 11.5 });
    expect(exchangeSplit(0)).toEqual({ offered: 0, due: 0, credit: 0 });
    expect(exchangeSplit(null)).toEqual({ offered: 0, due: 0, credit: 0 });
    expect(exchangeSplit(Number.NaN)).toEqual({ offered: 0, due: 0, credit: 0 });
  });
});

describe("the SAV settles the difference herself", () => {
  it("offers it all, or asks only a part", () => {
    expect(exchangeSplit(282.6, 0)).toEqual({ offered: 282.6, due: 0, credit: 0 });
    expect(exchangeSplit(282.6, 40)).toEqual({ offered: 242.6, due: 40, credit: 0 });
    expect(exchangeSplit(282.6, null)).toEqual({ offered: 0, due: 282.6, credit: 0 });
  });
  it("never asks more than the difference, and changes nothing for a cheaper size", () => {
    expect(exchangeSplit(43.2, 500)).toEqual({ offered: 0, due: 43.2, credit: 0 });
    expect(exchangeSplit(-11.5, 40)).toEqual({ offered: 0, due: 0, credit: 11.5 });
  });
  it("proposes from our real cost, not from the price on the site", () => {
    const cost = (chf: number, source: PurchaseCost["source"] = "StockX"): PurchaseCost => ({ source, chf, stockxChf: 348.63, goatChf: chf, url: null });
    // #7901, paid 176.40: the 43 is +282.60 on the site, 205.93 on GOAT; the 45 is +46.60 and costs less than he paid.
    expect(suggestedCustomerPays(176.4, 282.6, cost(205.93, "GOAT"))).toBe(0);
    expect(suggestedCustomerPays(176.4, 46.6, cost(156.1))).toBe(0);
    // Really dearer: what it costs us more, never above the difference on the site.
    expect(suggestedCustomerPays(176.4, 137.6, cost(230.23))).toBe(54);
    expect(suggestedCustomerPays(176.4, 60, cost(250))).toBe(60);
    // Cost unknown, or under 20: the rule.
    expect([suggestedCustomerPays(176.4, 282.6, null), suggestedCustomerPays(176.4, 8, cost(100)), suggestedCustomerPays(null, 282.6, cost(200))]).toEqual([null, null, null]);
    expect(typedCustomerPays(null, 282.6, 0)).toBe(0);
    expect(typedCustomerPays("30", 282.6, 0)).toBe(30);
    expect(costWords({ ...cost(206.97, "GOAT"), sizeUs: "9.5" })).toBe("Moins cher sur GOAT : ≈ 207 CHF tout compris (neuf, taille US 9.5), contre ≈ 349 sur StockX");
    expect(costWords(cost(156.1))).toBe("Nous coûte ≈ 156 CHF sur StockX");
    expect([sayToCustomer(0), sayToCustomer(54)]).toEqual(["À dire au client : même prix, rien à payer", "À dire au client : 54.00 CHF de plus"]);
  });
  it("reads what she types: untouched is the rule, anything else than 0 to the difference is refused", () => {
    expect(typedCustomerPays(null, 282.6)).toBeNull();
    expect(["0", "40", "40,50", "282.60", " 100 "].map((t) => typedCustomerPays(t, 282.6))).toEqual([0, 40, 40.5, 282.6, 100]);
    expect(["", "-5", "abc", "300", "1.234"].map((t) => typedCustomerPays(t, 282.6))).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
  it("reads the request: absent is the rule, a text or a negative amount is refused", () => {
    expect([undefined, null, 0, 40].map(customerPaysFrom)).toEqual([null, null, 0, 40]);
    expect(["40", -1, Number.NaN, {}].map(customerPaysFrom)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("worthGoat", () => {
  it("only when StockX has none, or asks 100 more than what the customer paid", () => {
    expect(worthGoat(176.4, 459, 348.63)).toBe(true);
    expect(worthGoat(176.4, 459, null)).toBe(true);
    expect(worthGoat(176.4, 459, 276.4)).toBe(true);
    expect(worthGoat(176.4, 459, 276.3)).toBe(false);
  });
  it("never when the customer has nothing to pay anyway, or the price paid is unknown", () => {
    expect(worthGoat(176.4, 190, null)).toBe(false);
    expect(worthGoat(176.4, null, null)).toBe(false);
    expect(worthGoat(null, 459, null)).toBe(false);
  });
});
