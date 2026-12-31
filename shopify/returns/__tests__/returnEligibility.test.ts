import { describe, expect, it } from "vitest";
import {
  PUBLIC_RETURN_MAX_UNIT_PRICE_CHF,
  hasCompareAtPromo,
  isPriceOverReturnLimit,
  isSaleCollectionHandle,
  isSaleOrPromoItem,
  resolveReturnExcludeReason,
  splitReturnableByEligibility,
} from "../returnEligibility";

describe("returnEligibility", () => {
  it(`blocks CHF prices over ${PUBLIC_RETURN_MAX_UNIT_PRICE_CHF}`, () => {
    expect(isPriceOverReturnLimit(650, "CHF")).toBe(false);
    expect(isPriceOverReturnLimit(650.01, "CHF")).toBe(true);
    expect(isPriceOverReturnLimit(900, "EUR")).toBe(false);
  });

  it("detects soldes collections and tags", () => {
    expect(isSaleCollectionHandle("soldes-48h")).toBe(true);
    expect(isSaleCollectionHandle("new-arrivals")).toBe(false);
    expect(isSaleOrPromoItem({ unitAmount: 120, productTags: ["Soldes"] })).toBe(true);
    expect(isSaleOrPromoItem({ unitAmount: 120, delivery48h: "true" })).toBe(true);
    expect(isSaleOrPromoItem({ unitAmount: 120, priceLocked: "true" })).toBe(true);
  });

  it("detects prix barré via compare-at", () => {
    expect(hasCompareAtPromo(149, 199)).toBe(true);
    expect(hasCompareAtPromo(199, 199)).toBe(false);
  });

  it("accepts every item since 23.12: soldes, 48 h, own stock, discounts, over CHF 650 (Théo)", () => {
    const { allowed, excluded } = splitReturnableByEligibility([
      { unitAmount: 100, currencyCode: "CHF" },
      { unitAmount: 700, currencyCode: "CHF", delivery48h: "true" },
      { unitAmount: 180, currencyCode: "CHF", collectionHandles: ["soldes"] },
      { unitAmount: 120, currencyCode: "CHF", priceLocked: "true" },
      { unitAmount: 149, currencyCode: "CHF", compareAtPrice: 199 },
    ]);
    expect(allowed).toHaveLength(5);
    expect(excluded).toHaveLength(0);
    expect(resolveReturnExcludeReason({ unitAmount: 700, currencyCode: "CHF", delivery48h: "true" })).toBeNull();
  });
  it("refuses the Luxe pieces only: final sale (Théo, 29.12)", () => {
    const { allowed, excluded } = splitReturnableByEligibility([
      { sku: "LUX-B6710889", unitAmount: 1420, currencyCode: "CHF" },
      { sku: null, unitAmount: 1420, currencyCode: "CHF", productTags: ["Luxe", "noel10-exclu"] },
      { sku: "FD4116-400", unitAmount: 186, currencyCode: "CHF", productTags: ["nike", "luxe-inspired"] },
    ]);
    expect(excluded.map((l) => l.excludeReason)).toEqual(["FINAL_SALE", "FINAL_SALE"]);
    expect(allowed.map((l) => l.sku)).toEqual(["FD4116-400"]);
  });
  describe("a discount is never a sale (Théo, 23.12)", () => {
    it("« hors soldes » collections and tags are not sale ones (#8040 Moon Boot in noel-10-hors-soldes)", () => {
      expect(isSaleCollectionHandle("noel-10-hors-soldes")).toBe(false);
      expect(isSaleCollectionHandle("non-soldes")).toBe(false);
      expect(isSaleCollectionHandle("sans-les-soldes")).toBe(false);
      expect(isSaleCollectionHandle("soldes")).toBe(true);
      expect(isSaleCollectionHandle("black-friday-soldes")).toBe(true);
      expect(isSaleOrPromoItem({ unitAmount: 278.1, listUnitAmount: 309, collectionHandles: ["noel-10-hors-soldes"] })).toBe(false);
      expect(isSaleOrPromoItem({ unitAmount: 278.1, productTags: ["hors-soldes"] })).toBe(false);
    });

    it("judges a struck price against the price before discounts (FIRST10, Google GSF-SPD)", () => {
      // compare-at equal to the list price, 10 % code at checkout: not a sale.
      expect(isSaleOrPromoItem({ unitAmount: 278.1, listUnitAmount: 309, compareAtPrice: 309 })).toBe(false);
      // A real struck price stays a sale, with or without a code on top.
      expect(isSaleOrPromoItem({ unitAmount: 225, listUnitAmount: 250, compareAtPrice: 320 })).toBe(true);
      // Old callers without the list price keep the previous behaviour.
      expect(isSaleOrPromoItem({ unitAmount: 278.1, compareAtPrice: 309 })).toBe(true);
    });
  });
});
