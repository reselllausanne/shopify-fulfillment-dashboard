import { describe, expect, it } from "vitest";
import { EXCHANGE_OFFER_BELOW, customerPaysFrom, exchangeSplit, typedCustomerPays } from "./exchangeOffer";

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
