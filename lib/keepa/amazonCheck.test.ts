import { describe, expect, it } from "vitest";
import { amazonMargin, cheapestNewPrice, matchListings, normalizeCode, verdictFor, waitMsForTokens } from "./amazonCheck";

const current = (o: Record<number, number>) => Array.from({ length: 20 }, (_, i) => o[i] ?? -1);

describe("amazonCheck", () => {
  it("treats UPC and EAN forms of one barcode as the same code", () => {
    expect(normalizeCode("0196153745826")).toBe(normalizeCode("196153745826"));
  });

  it("takes the cheapest new offer with shipping, NEW only as fallback", () => {
    expect(cheapestNewPrice(current({ 1: 9000, 7: 12990, 10: 11990 }))).toBe(119.9);
    expect(cheapestNewPrice(current({ 1: 9000 }))).toBe(90);
    expect(cheapestNewPrice(current({ 0: -2 }))).toBeNull();
  });

  it("keeps the priced listing for a barcode Keepa maps to two ASINs", () => {
    const m = matchListings(["0196153745826"], [
      { asin: "A1", upcList: ["196153745826"], stats: { current: current({}) } },
      { asin: "A2", eanList: ["0196153745826"], stats: { current: current({ 10: 15000, 11: 4 }) } },
    ]);
    expect(m.get("0196153745826")).toMatchObject({ asin: "A2", priceNow: 150, newOffers: 4 });
  });

  it("removes VAT and the referral fee on the gross price before our cost", () => {
    const m = amazonMargin({ priceInclVat: 119, vatRate: 0.19, referralFeeRate: 0.15, chfPerUnit: 0.94, costChf: 60 });
    // 119 / 1.19 = 100, fee 17.85 → payout 82.15 EUR = 77.22 CHF → 17.22 CHF left
    expect(m).toMatchObject({ payout: 82.15, payoutChf: 77.22, marginChf: 17.22 });
    expect(verdictFor({} as never, m, 15)).toBe("rentable");
    expect(verdictFor({} as never, { ...m, marginChf: -1 }, 15)).toBe("perte");
    expect(verdictFor(undefined, null, 15)).toBe("absent");
  });

  it("waits for the refill when a batch needs more tokens than left", () => {
    expect(waitMsForTokens({ tokensLeft: 50, refillIn: 10_000, refillRate: 20 }, 20)).toBe(0);
    expect(waitMsForTokens({ tokensLeft: 0, refillIn: 10_000, refillRate: 20 }, 20)).toBe(10_500);
    expect(waitMsForTokens({ tokensLeft: 0, refillIn: 10_000, refillRate: 20 }, 60)).toBe(130_500);
  });
});
