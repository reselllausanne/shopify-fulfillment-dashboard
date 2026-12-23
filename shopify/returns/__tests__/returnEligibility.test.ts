import { describe, expect, it } from "vitest";
import {
  PUBLIC_RETURN_MAX_UNIT_PRICE_CHF,
  hasCompareAtPromo,
  isPriceOverReturnLimit,
  isSaleCollectionHandle,
  hasSaleTag,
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
    // "hors soldes" = not on sale: the Christmas collection must stay returnable (order #8040, 2026-12-23).
    expect(isSaleCollectionHandle("noel-10-hors-soldes")).toBe(false);
    expect(isSaleCollectionHandle("ohne-sale")).toBe(false);
    expect(isSaleCollectionHandle("soldes-hiver")).toBe(true);
    expect(hasSaleTag(["hors soldes"])).toBe(false);
    expect(hasSaleTag(["liquidation"])).toBe(true);
    expect(isSaleOrPromoItem({ unitAmount: 120, productTags: ["Soldes"] })).toBe(true);
    expect(isSaleOrPromoItem({ unitAmount: 120, delivery48h: "true" })).toBe(true);
    expect(isSaleOrPromoItem({ unitAmount: 120, priceLocked: "true" })).toBe(true);
  });

  it("detects prix barré via compare-at", () => {
    expect(hasCompareAtPromo(149, 199)).toBe(true);
    expect(hasCompareAtPromo(199, 199)).toBe(false);
  });

  it("splits lines and prefers price reason first", () => {
    const { allowed, excluded } = splitReturnableByEligibility([
      { unitAmount: 100, currencyCode: "CHF" },
      { unitAmount: 700, currencyCode: "CHF", delivery48h: "true" },
      { unitAmount: 180, currencyCode: "CHF", collectionHandles: ["soldes"] },
    ]);
    expect(allowed).toHaveLength(1);
    expect(excluded.map((e) => e.excludeReason)).toEqual(["PRICE_OVER_LIMIT", "SALE_OR_PROMO"]);
    expect(resolveReturnExcludeReason({ unitAmount: 700, currencyCode: "CHF", delivery48h: "true" })).toBe(
      "PRICE_OVER_LIMIT"
    );
  });
});
