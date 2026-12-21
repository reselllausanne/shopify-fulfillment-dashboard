import { describe, expect, it } from "vitest";
import { EXCHANGE_OFFER_BELOW, exchangeSplit } from "./exchangeOffer";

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
