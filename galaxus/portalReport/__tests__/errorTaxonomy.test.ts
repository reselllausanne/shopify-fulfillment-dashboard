import { describe, expect, it } from "vitest";
import { normalizeErrorCode, supplierKeyFromProviderKey } from "../errorTaxonomy";

describe("normalizeErrorCode (real EN titles seen 21 Aug - 26 Nov 2026)", () => {
  const cases: Array<[string, string]> = [
    ["Property value missing", "SPEC_MISSING"],
    ["Product Type assignment is missing", "CATEGORY"],
    ["GTIN not globally valid", "GTIN_INVALID"],
    ["GTIN contains only zeros", "GTIN_INVALID"],
    ["GTIN is wrong", "GTIN_INVALID"],
    ["GTIN is missing", "GTIN_MISSING"],
    ["Out of stock at the partner", "OUT_OF_STOCK"],
    ["Image is missing", "IMAGE_MISSING"],
    ["Image download error", "IMAGE_DOWNLOAD"],
    ["The image is a logo or a placeholder", "IMAGE_PLACEHOLDER"],
    ["Display resolution is too low after cropping", "IMAGE_LOWRES"],
    ["Maximum length of  product name exceeded", "TITLE_LEN"],
    ["Product name is missing", "TITLE_MISSING"],
    ["Purchase price is outside the valid range", "PRICE_RANGE"],
    ["Brand name is formally incorrect", "BRAND"],
    ["Brand is missing", "BRAND"],
    ["Product is missing compliance information", "COMPLIANCE"],
    ["Product is not compliant due to product specification", "COMPLIANCE"],
    ["The product is blocked due to unmet country-specific compliance requirements.", "COMPLIANCE"],
    ["Product is not compliant", "COMPLIANCE"],
    ["Partner-side product cancellation", "PARTNER_CANCEL"],
    ["Blocked for sale", "OTHER"],
    ["Minimum order quantity is too high for customer orders", "OTHER"],
    ["Completely unknown wording", "OTHER"],
  ];
  it.each(cases)("%s -> %s", (title, code) => {
    expect(normalizeErrorCode({ title })).toBe(code);
  });

  it("is tolerant to DE / FR wording", () => {
    expect(normalizeErrorCode({ title: "GTIN nicht global gültig" })).toBe("GTIN_INVALID");
    expect(normalizeErrorCode({ title: "GTIN fehlt" })).toBe("GTIN_MISSING");
    expect(normalizeErrorCode({ title: "Bild fehlt" })).toBe("IMAGE_MISSING");
    expect(normalizeErrorCode({ title: "Produkttyp-Zuordnung fehlt" })).toBe("CATEGORY");
    expect(normalizeErrorCode({ title: "Image manquante" })).toBe("IMAGE_MISSING");
    expect(normalizeErrorCode({ title: "GTIN non valide au niveau mondial" })).toBe("GTIN_INVALID");
    expect(normalizeErrorCode({ title: "Marque manquante" })).toBe("BRAND");
    expect(normalizeErrorCode({ title: "Produit non conforme" })).toBe("COMPLIANCE");
  });

  it("falls back to the feed field only when there is no title", () => {
    expect(normalizeErrorCode({ title: "", feedField: "Gtin" })).toBe("GTIN_INVALID");
    expect(normalizeErrorCode({ title: "???", feedField: "Gtin" })).toBe("OTHER");
  });
});

describe("supplierKeyFromProviderKey", () => {
  it("takes the prefix before the first underscore", () => {
    expect(supplierKeyFromProviderKey("NER_000000001007")).toBe("NER");
    expect(supplierKeyFromProviderKey("stx_198480965312")).toBe("STX");
    expect(supplierKeyFromProviderKey("NOUNDERSCORE")).toBeNull();
    expect(supplierKeyFromProviderKey("")).toBeNull();
    expect(supplierKeyFromProviderKey(null)).toBeNull();
  });
});
