import { describe, expect, it } from "vitest";
import { buildStxDualPriceFields } from "@/galaxus/stx/variantPriceLanes";
import { goatAllInChf, type GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { goatKeyOfSize, goatRowOf, goatSizeOf, isGoatRow, sameSizeChart, stockxRowsOf, swissAskFromCatalog, withGoatOffer, type GoatOffer } from "./goatLane";

const model: GoatCostModel = { usdChf: 0.8, shipUsd: 50, vat: 0.081, importFeeChf: 20, minSavingChf: 30, minSavingPct: 0.12 };
const lane = (type: string, price: number, asks = 3) => ({ type, price, asks, bids: 0, highest_bid: null, updated_at: "2026-12-28T00:00:00Z" });
const variant = (id: string, size: string, rows: ReturnType<typeof lane>[], extra: object = {}) => ({ id, size, size_type: "us m", sizes: [{ type: "us m", size: `US M ${size}` }], prices: rows, ...extra });
const product = (variants: object[], extra: object = {}) => ({ id: "p1", title: "Nike Dunk Low Panda", brand: "Nike", gender: "men", sku: "DD1391-100", variants, ...extra });
const goat = (asks: Record<string, number>, name = "Nike Dunk Low 'Panda'"): GoatOffer => ({ goatId: 7, name, slug: "dunk-low-dd1391-100", asks: Object.fromEntries(Object.entries(asks).map(([s, usd]) => [s, { usd }])) });
const variantsOf = (p: unknown) => (p as { variants: Array<{ prices: Array<Record<string, unknown>> }> }).variants;

describe("sizes", () => {
  it("reads a StockX size and whose chart it is", () => {
    expect(goatSizeOf("US M 9.5")).toEqual({ size: "9.5", scale: "men" });
    expect(goatSizeOf("US W 8")).toEqual({ size: "8", scale: "women" });
    expect(goatSizeOf("8W")).toEqual({ size: "8", scale: "women" });
    expect(goatSizeOf("4Y")).toEqual({ size: "4", scale: "kids" });
    expect(goatSizeOf("10.5C")).toEqual({ size: "10.5", scale: "kids" });
    expect(goatSizeOf("US 2XL")).toEqual({ size: "xxl", scale: "alpha" });
    expect(goatSizeOf("32")).toEqual({ size: "32", scale: "waist" });
    expect(goatSizeOf("M 8 / W 10")).toBeNull();
    expect(goatSizeOf(null)).toBeNull();
  });
  it("spells a GOAT size the same way", () => {
    expect([goatKeyOfSize("10W"), goatKeyOfSize("4Y"), goatKeyOfSize(9.5), goatKeyOfSize("2XL"), goatKeyOfSize("M")]).toEqual(["10", "4", "9.5", "xxl", "m"]);
  });
  it("women's sizes only match a women's GOAT product, men's never do", () => {
    expect(sameSizeChart(["women"], "Nike Wmns Dunk Low 'Panda'")).toBe(true);
    expect(sameSizeChart(["women"], "Nike Dunk Low 'Panda'")).toBe(false);
    expect(sameSizeChart(["men"], "Nike Wmns Dunk Low 'Panda'")).toBe(false);
    expect(sameSizeChart(["men"], "Nike Dunk Low GS 'Panda'")).toBe(false);
    expect(sameSizeChart(["men", "women"], "Crocs Classic Clog")).toBe(false);
    expect(sameSizeChart(["plain"], "Nike Dunk Low 'Panda'")).toBe(false);
    expect(sameSizeChart(["kids"], "Nike Dunk Low GS 'Panda'")).toBe(true);
  });
});

describe("withGoatOffer", () => {
  // 150 USD on GOAT = (150 + 50) × 0.8 × 1.081 + 20 = 192.96 CHF at our door.
  const cost = goatAllInChf(150, model);

  it("takes GOAT when it is 12 % cheaper, and every reader prices it at what GOAT costs us", () => {
    const p = product([variant("a", "9", [lane("standard", 220)]), variant("b", "10", [lane("standard", 220)])]);
    const out = withGoatOffer(p, goat({ "9": 150 }), model);
    const row = goatRowOf(variantsOf(out)[0])!;
    expect(row.goat).toMatchObject({ id: 7, size: "9", ask_usd: 150, cost_chf: cost, live: false });
    expect(row.stockx).toMatchObject({ type: "standard", price: 220 });
    const fields = buildStxDualPriceFields(variantsOf(out)[0]!, out as never, "x")!;
    expect(fields.standardBuyPrice).toBeCloseTo(cost, 1);
    expect(fields.price).toBeCloseTo(cost, 1);
    expect(fields).toMatchObject({ stock: 1, deliveryType: "standard", expressBuyPrice: null });
    expect(goatRowOf(variantsOf(out)[1])).toBeNull();
  });

  it("leaves StockX alone under 12 %, also when its express lane is the cheapest", () => {
    const near = product([variant("a", "9", [lane("standard", 175)])]);
    expect(withGoatOffer(near, goat({ "9": 150 }), model)).toBe(near);
    const express = product([variant("a", "9", [lane("standard", 300), lane("express_expedited", 170)])]);
    expect(withGoatOffer(express, goat({ "9": 150 }), model)).toBe(express);
  });

  it("sells a size StockX has nobody for", () => {
    const p = product([variant("a", "9", []), variant("b", "10", [lane("standard", 200)])]);
    const out = withGoatOffer(p, goat({ "9": 150 }), model);
    expect(goatRowOf(variantsOf(out)[0])).toMatchObject({ stockx: null, asks: 1 });
    expect(buildStxDualPriceFields(variantsOf(out)[0]!, out as never, "x")!.price).toBeCloseTo(cost, 1);
  });

  it("run twice changes nothing, and taking GOAT away gives the StockX rows back", () => {
    const p = product([variant("a", "9", [lane("standard", 220), lane("express_expedited", 400)]), variant("b", "10", [])]);
    const once = withGoatOffer(p, goat({ "9": 150, "10": 160 }), model);
    expect(withGoatOffer(once, goat({ "9": 150, "10": 160 }), model, { previous: once })).toEqual(once);
    const back = withGoatOffer(once, null, model);
    expect(back).toEqual(p);
    expect(variantsOf(back).flatMap((v) => stockxRowsOf(v.prices)).some(isGoatRow)).toBe(false);
  });

  it("keeps the published price while only the dollar moves, follows a real move", () => {
    const p = product([variant("a", "9", [lane("standard", 260)])]);
    const once = withGoatOffer(p, goat({ "9": 150 }), model);
    const dollar = withGoatOffer(p, goat({ "9": 150 }), { ...model, usdChf: 0.804 }, { previous: once });
    expect(goatRowOf(variantsOf(dollar)[0])!.price).toBe(goatRowOf(variantsOf(once)[0])!.price);
    const moved = withGoatOffer(p, goat({ "9": 160 }), model, { previous: once });
    expect(goatRowOf(variantsOf(moved)[0])!.price).toBeGreaterThan(goatRowOf(variantsOf(once)[0])!.price);
  });

  it("refuses what is not surely the same pair: other chart, brand in British sizes, size listed twice, absurd price", () => {
    const p = product([variant("a", "9", [lane("standard", 400)]), variant("b", "10", [lane("standard", 400)])]);
    expect(withGoatOffer(p, goat({ "9": 150 }, "Nike Wmns Dunk Low"), model)).toBe(p);
    const prada = product([variant("a", "9", [lane("standard", 900)])], { brand: "Prada" });
    expect(withGoatOffer(prada, goat({ "9": 300 }), model)).toBe(prada);
    const twice = product([variant("a", "9", [lane("standard", 400)]), variant("b", "9", [lane("standard", 400)])]);
    expect(withGoatOffer(twice, goat({ "9": 150 }), model)).toBe(twice);
    const dear = product([variant("a", "9", [lane("standard", 900)]), variant("b", "10", [lane("standard", 900)])]);
    expect(withGoatOffer(dear, goat({ "9": 150 }), model)).toBe(dear);
    const dream = product([variant("a", "9", []), variant("b", "10", [lane("standard", 40)])]);
    expect(withGoatOffer(dream, goat({ "9": 150 }), model)).toBe(dream);
    const hidden = product([variant("a", "9", [lane("standard", 400)], { hidden: true })]);
    expect(withGoatOffer(hidden, goat({ "9": 150 }), model)).toBe(hidden);
  });
});

describe("swissAskFromCatalog", () => {
  it("reads the Swiss price between the two lists", () => {
    // HK 778 = 100 USD. The American list 10 USD over ours says which of the two cases it is.
    expect(swissAskFromCatalog(778, 200)).toBe(98);
    expect(swissAskFromCatalog(778, 92)).toBe(82);
    expect(swissAskFromCatalog(778, 50)).toBe(79);
    expect(swissAskFromCatalog(778, null)).toBe(98);
    expect(swissAskFromCatalog(null, 100)).toBeNull();
    expect(swissAskFromCatalog(0, 100)).toBeNull();
  });
});
