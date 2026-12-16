import { describe, expect, it } from "vitest";
import { candidatesAgree, namesAgree } from "../items";
import { bareMarketSize } from "../pricing";
import type { CatalogCandidate } from "../types";

const cand = (over: Partial<CatalogCandidate>): CatalogCandidate => ({
  source: "KICKDB",
  gtin: "4066756263393",
  brand: "adidas",
  name: "adidas Yeezy Slide Slate Marine",
  styleCode: "ID2349",
  colorway: null,
  sizeSystem: "EU",
  sizeLabel: "EU 39",
  sizeEu: "39",
  sizeUs: null,
  imageUrl: null,
  kickdbVariantId: null,
  supplierVariantId: null,
  altGtins: [],
  ...over,
});

describe("names across sources", () => {
  it("tolerates another wording of the same shoe", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", "Yeezy Slide 'Slate Marine'")).toBe(true);
    expect(namesAgree("Crocs Pollex Clog by Salehe Bembury Tide", "Crocs Pollex Clog by Salehe Bembury Tide - Turquoise Tonic")).toBe(true);
  });
  it("flags another shoe under the same barcode", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", "Nike Dunk Low Panda")).toBe(false);
  });
  it("says nothing when a source has no name", () => {
    expect(namesAgree("adidas Yeezy Slide Slate Marine", null)).toBe(true);
  });
  it("makes candidates disagree on a different name even with the same codes", () => {
    expect(candidatesAgree([cand({}), cand({ source: "SUPPLIER_VARIANT", name: "Nike Dunk Low Panda", sizeSystem: null, sizeLabel: "EU 39", sizeEu: null })])).toBe(false);
    expect(candidatesAgree([cand({}), cand({ source: "SUPPLIER_VARIANT", name: "Yeezy Slide Slate Marine", sizeSystem: null, sizeLabel: "EU 39", sizeEu: null })])).toBe(true);
  });
});

describe("market size matching", () => {
  it("reads the feeds' sizes the same way as the item's", () => {
    expect(bareMarketSize("EU 39")).toBe("39");
    expect(bareMarketSize("39")).toBe("39");
    expect(bareMarketSize("eu 42,5")).toBe("42.5");
    expect(bareMarketSize("36-37")).toBe("36-37");
    expect(bareMarketSize("EU 40.0")).toBe("40");
    expect(bareMarketSize(null)).toBe("");
  });
});
