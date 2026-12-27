import { describe, expect, it } from "vitest";
import { resaleEstimate, stockxVariantForEu, summarizeOffers, summarizeSales, trimOutliers, type MarketLine } from "../resalePrices";

const NOW = new Date("2026-12-22T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

describe("sales of the last 180 days", () => {
  it("keeps the window, converts to CHF, gives median and span", () => {
    const s = summarizeSales(
      [
        { amount: 100, at: daysAgo(2) },
        { amount: 120, at: daysAgo(30) },
        { amount: 140, at: daysAgo(170) },
        { amount: 999, at: daysAgo(200) },
      ],
      0.94,
      NOW
    );
    expect(s).toMatchObject({ count: 3, medianChf: 112.8, minChf: 94, maxChf: 131.6, days: 170 });
  });
  it("is empty without a sale in the window", () => {
    expect(summarizeSales([{ amount: 100, at: daysAgo(400) }], 1, NOW)).toMatchObject({ count: 0, medianChf: null, days: null });
  });
});

describe("resale estimate", () => {
  const line = (source: MarketLine["source"], kind: MarketLine["kind"], prices: number[]): MarketLine => ({
    source,
    kind,
    summary: kind === "offers" ? summarizeOffers(prices) : summarizeSales(prices.map((amount) => ({ amount, at: daysAgo(1) })), 1, NOW),
  });
  it("takes the median of the sales medians and ignores shop prices then", () => {
    expect(resaleEstimate([line("stockx", "sales", [100, 110, 120]), line("goat", "sales", [130]), line("google", "offers", [200])])).toEqual({ chf: 120, from: "sales" });
  });
  it("falls back on shop prices without any sale", () => {
    expect(resaleEstimate([line("stockx", "sales", []), line("google", "offers", [150, 170, 190])])).toEqual({ chf: 170, from: "offers" });
  });
  it("knows nothing without sales or offers", () => {
    expect(resaleEstimate([line("stockx", "sales", [])])).toEqual({ chf: null, from: null });
  });
});

describe("StockX variant of an EU size", () => {
  const variants = [
    { id: "a", sizes: [{ size: "US M 9", type: "us m" }, { size: "EU 42.5", type: "eu" }] },
    { id: "b", sizes: [{ size: "EU 44 2/3", type: "eu" }] },
  ];
  it("matches on the EU label, whatever the spelling", () => {
    expect(stockxVariantForEu(variants, "42,5")?.id).toBe("a");
    expect(stockxVariantForEu(variants, "EU 42.5")?.id).toBe("a");
    expect(stockxVariantForEu(variants, "44 2/3")?.id).toBe("b");
    expect(stockxVariantForEu(variants, "40")).toBeNull();
  });
});

describe("shop prices", () => {
  it("drops prices under half or over twice the median", () => {
    expect(trimOutliers([12, 110, 120, 130, 140, 320])).toEqual([110, 120, 130, 140]);
  });
});
