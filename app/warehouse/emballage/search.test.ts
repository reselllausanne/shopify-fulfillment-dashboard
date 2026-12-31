import { describe, expect, it } from "vitest";
import { isQuickQuery, matchRank, rowMatches, searchTokens, squash } from "./search";

const row = (o: Partial<Parameters<typeof rowMatches>[0]> = {}) => ({
  orderRef: "#8318",
  productName: "New Balance 1906R Silver Metallic",
  sizeLabel: "42",
  gtin: "199062880689",
  sku: "NER_199062880689",
  styleCode: "U1906980",
  customerName: "Client Test",
  tracking: null,
  supplierRef: null,
  ...o,
});

describe("squash / searchTokens", () => {
  it("ignores case, spaces, dashes and accents", () => {
    expect(squash("DD1391-100")).toBe("dd1391100");
    expect(searchTokens("  dd1391 100 ")).toEqual(["dd1391", "100"]);
    expect(searchTokens("Élan")).toEqual(["elan"]);
  });
});

describe("rowMatches", () => {
  it("finds a row by the start of its style code, whatever the spelling", () => {
    expect(rowMatches(row(), searchTokens("U1906"))).toBe(true);
    expect(rowMatches(row(), searchTokens("u 1906"))).toBe(true);
    expect(rowMatches(row({ styleCode: "DD1391-100" }), searchTokens("dd1391100"))).toBe(true);
  });
  it("needs every word, each in one field", () => {
    expect(rowMatches(row(), searchTokens("1906r silver"))).toBe(true);
    expect(rowMatches(row(), searchTokens("1906r black"))).toBe(false);
  });
  it("finds nothing when nothing matches", () => {
    expect(rowMatches(row(), searchTokens("U1900"))).toBe(false);
  });
  it("finds by order, barcode and shelf place", () => {
    expect(rowMatches(row(), searchTokens("8318"))).toBe(true);
    expect(rowMatches(row({ pair: { unitId: "u", shortRef: "0BB9-E44F", locationCode: "B2-R01-T03-N02", locationShortCode: null, ownerName: null, allocationId: null, imageUrl: null } }), searchTokens("b2-r01"))).toBe(true);
  });
});

describe("matchRank", () => {
  it("puts an exact code first, then a code that starts with the search", () => {
    expect(matchRank(row(), searchTokens("u1906980"))).toBe(0);
    expect(matchRank(row(), searchTokens("u1906"))).toBe(1);
    expect(matchRank(row(), searchTokens("silver"))).toBe(2);
  });
});

describe("isQuickQuery", () => {
  it("answers typed text, not a barcode or parcel number on its way in", () => {
    expect(isQuickQuery("U1")).toBe(true);
    expect(isQuickQuery("8318")).toBe(true);
    expect(isQuickQuery("u")).toBe(false);
    expect(isQuickQuery("4056133050135")).toBe(false);
  });
});
