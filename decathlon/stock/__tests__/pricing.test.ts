import { describe, expect, it } from "vitest";
import { DECATHLON_COSTS, decathlonExtraCosts, decathlonListPrice, decathlonPayout } from "../pricing";

describe("Decathlon price", () => {
  it("pays what Decathlon really paid on a real line (28 November 2026: 118.67 CHF)", () => {
    // 118.67 − 20.17 commission − 8.89 VAT.
    expect(decathlonPayout(118.67)).toBeCloseTo(89.61, 2);
  });

  it("always leaves the warehouse price plus our costs, to the cent, at every price", () => {
    const extra = decathlonExtraCosts();
    expect(extra).toBeGreaterThan(DECATHLON_COSTS.monthlyFeesChf / DECATHLON_COSTS.monthlySales);
    for (let w = 5; w <= 285; w += 0.5) {
      const p = decathlonListPrice({ warehousePriceChf: w });
      if (p.priceChf === null) throw new Error(`no price at ${w}`);
      expect(p.payoutChf).toBeGreaterThanOrEqual(w + extra - 0.005);
      expect(Number.isInteger(p.priceChf)).toBe(true);
      // Not dearer than needed either: one franc less would lose.
      expect(decathlonPayout(p.priceChf - 1)).toBeLessThan(w + extra);
    }
  });

  it("covers the losses of the returns it expects", () => {
    // 100 sales, 20 come back: their parcels and handling are paid by the 80 kept ones.
    const c = DECATHLON_COSTS;
    const lost = 20 * (c.parcelChf + c.returnHandlingChf);
    const collected = 80 * (decathlonExtraCosts() - (c.parcelChf - c.galaxusParcelChf) - c.monthlyFeesChf / c.monthlySales);
    expect(collected).toBeGreaterThanOrEqual(lost - 0.5);
  });

  it("never sells under the purchase cost nor under the price set by hand on the site", () => {
    const cost = decathlonListPrice({ warehousePriceChf: 60, costChf: 100 });
    expect(cost.priceChf !== null && cost.payoutChf).toBeGreaterThan(100);
    expect(decathlonListPrice({ warehousePriceChf: 69, sitePriceChf: 129 }).priceChf).toBe(129);
  });

  it("follows a commission raise, never a cut", () => {
    const base = decathlonListPrice({ warehousePriceChf: 97 }).priceChf!;
    const raised = decathlonListPrice({ warehousePriceChf: 97, commissionRate: 0.2 });
    expect(raised.priceChf!).toBeGreaterThan(base);
    expect(decathlonPayout(raised.priceChf!, 0.2)).toBeGreaterThanOrEqual(97 + decathlonExtraCosts() - 0.005);
    expect(decathlonListPrice({ warehousePriceChf: 97, commissionRate: 0.1 }).priceChf).toBe(base);
  });

  it("gives no price without a warehouse price, nor above the ceiling", () => {
    expect(decathlonListPrice({ warehousePriceChf: 0, costChf: 80 })).toEqual({ priceChf: null, reason: "NO_PRICE" });
    expect(decathlonListPrice({ warehousePriceChf: NaN })).toEqual({ priceChf: null, reason: "NO_PRICE" });
    expect(decathlonListPrice({ warehousePriceChf: 350 })).toEqual({ priceChf: null, reason: "OVER_CAP" });
  });
});
