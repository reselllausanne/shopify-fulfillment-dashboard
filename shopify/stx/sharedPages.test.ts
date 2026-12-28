import { describe, expect, it } from "vitest";
import { buildBarcodeOwners, sizeMatchAllowed } from "@/shopify/stx/sharedPages";

const key = (v: string | null) => String(v ?? "").replace(/^0+/, "");
const owners = buildBarcodeOwners(
  [
    { slug: "skylon-11-womens", gtin: "0198959347526", ean: null },
    { slug: "skylon-11", gtin: "198959303355", ean: "198959303355" },
    { slug: "skylon-11", gtin: "111", ean: null },
    { slug: "skylon-11-womens", gtin: "111", ean: null },
    { slug: null, gtin: "222", ean: null },
  ],
  key
);

describe("size match on a page shared by two StockX products", () => {
  it("refuses a size that carries the other product's barcode", () => {
    expect(sizeMatchAllowed(key("198959347526"), "skylon-11", owners)).toBe(false);
    expect(sizeMatchAllowed(key("198959303355"), "skylon-11-womens", owners)).toBe(false);
  });

  it("keeps the size match for the product's own barcode, no barcode, an unknown one or a common one", () => {
    expect(sizeMatchAllowed(key("198959347526"), "skylon-11-womens", owners)).toBe(true);
    expect(sizeMatchAllowed("", "skylon-11", owners)).toBe(true);
    expect(sizeMatchAllowed("999", "skylon-11", owners)).toBe(true);
    expect(sizeMatchAllowed("111", "skylon-11", owners)).toBe(true);
    expect(sizeMatchAllowed("222", "skylon-11", owners)).toBe(true);
  });
});
