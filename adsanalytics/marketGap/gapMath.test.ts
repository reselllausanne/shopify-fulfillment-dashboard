import { describe, expect, it } from "vitest";

import {
  ageHours,
  microsToChf,
  parseShopifyOfferId,
  ratio,
  retailChfFromUsd,
  retailUsdFromKickdb,
  stockxSignalsFromStoredBuy,
} from "@/adsanalytics/marketGap/gapMath";

describe("stockxSignalsFromStoredBuy", () => {
  it("reverses the stored buy (ask x 1.1065 + 20) to the ask and rebuilds the all-in", () => {
    const s = stockxSignalsFromStoredBuy(130.65, { urlKey: "nike-dunk-low-panda", name: "Nike Dunk Low Panda" });
    expect(s.askChf).toBe(100);
    expect(s.allInChf).toBe(130.65);
  });

  it("is round-trip stable on a typical sneaker price", () => {
    const ask = 187;
    const stored = Math.round((ask * 1.1065 + 20) * 100) / 100;
    const s = stockxSignalsFromStoredBuy(stored, { urlKey: "jordan-4-retro", name: "Jordan 4 Retro" });
    expect(s.askChf).toBeCloseTo(ask, 1);
    expect(s.allInChf).toBeCloseTo(stored, 1);
  });

  it("returns nulls without a usable stored buy", () => {
    expect(stockxSignalsFromStoredBuy(null)).toEqual({ askChf: null, allInChf: null });
    expect(stockxSignalsFromStoredBuy(0)).toEqual({ askChf: null, allInChf: null });
    expect(stockxSignalsFromStoredBuy(15)).toEqual({ askChf: null, allInChf: null });
  });
});

describe("retail and ratios", () => {
  it("converts the US list price with the configured factor", () => {
    expect(retailChfFromUsd(115, 1.1)).toBe(126.5);
    expect(retailChfFromUsd(null, 1.1)).toBeNull();
    expect(retailChfFromUsd(0, 1.1)).toBeNull();
  });

  it("ratio is a / b, null when either side is missing", () => {
    expect(ratio(150, 120)).toBe(1.25);
    expect(ratio(null, 120)).toBeNull();
    expect(ratio(150, 0)).toBeNull();
  });

  it("ageHours from a timestamp", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(ageHours(new Date("2026-12-07T12:00:00Z"), now)).toBe(72);
    expect(ageHours(null, now)).toBeNull();
  });
});

describe("retailUsdFromKickdb", () => {
  const traits = [
    { trait: "Estimated Retail Price", value: "0" },
    { trait: "Retail Price", value: "115" },
  ];

  it("prefers the retailPrice column", () => {
    expect(retailUsdFromKickdb(110, traits)).toEqual({ usd: 110, source: "column" });
  });

  it("falls back to the exact 'Retail Price' trait, never 'Estimated Retail Price'", () => {
    expect(retailUsdFromKickdb(0, traits)).toEqual({ usd: 115, source: "trait" });
    expect(retailUsdFromKickdb(null, [{ trait: "Estimated Retail Price", value: "180" }])).toEqual({ usd: null, source: null });
    expect(retailUsdFromKickdb(null, [{ name: "Retail Price", value: "$140" }])).toEqual({ usd: 140, source: "trait" });
    expect(retailUsdFromKickdb(null, null)).toEqual({ usd: null, source: null });
  });
});

describe("offer ids and micros", () => {
  it("parses shopify_CH ids case-insensitively", () => {
    expect(parseShopifyOfferId("shopify_CH_15432090222978_57038525858178")).toEqual({
      productId: "15432090222978",
      variantId: "57038525858178",
    });
    expect(parseShopifyOfferId("shopify_ch_1_2")).toEqual({ productId: "1", variantId: "2" });
    expect(parseShopifyOfferId("shopify_DE_1_2")).toBeNull();
    expect(parseShopifyOfferId("12345")).toBeNull();
  });

  it("micros to CHF", () => {
    expect(microsToChf("199000000")).toBe(199);
    expect(microsToChf(0)).toBeNull();
  });
});
