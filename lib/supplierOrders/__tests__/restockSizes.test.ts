import { describe, expect, it } from "vitest";
import { addStockxSizes, catalogSearchQuery, catalogSizeKey, modelCode, stockxSizeLabel, styleFromSku, type CatalogSize } from "../restockSizes";

describe("catalogSearchQuery", () => {
  it("looks a barcode up by barcode", () => {
    expect(catalogSearchQuery({ gtin: "0196437182102" })).toBe("barcode:0196437182102");
    expect(catalogSearchQuery({ q: "196437182102" })).toBe("barcode:196437182102");
  });
  it("looks a style code up by SKU prefix", () => {
    expect(catalogSearchQuery({ style: "192SU242051F" })).toBe("sku:192SU242051F*");
  });
  it("keeps free text, without search syntax", () => {
    expect(catalogSearchQuery({ q: '  essentials hoodie "grey" ' })).toBe("essentials hoodie grey");
    expect(catalogSearchQuery({ q: "title:x" })).toBe("title x");
  });
  it("has nothing to look for on an empty filter", () => {
    expect(catalogSearchQuery({ q: " " })).toBeNull();
    expect(catalogSearchQuery({})).toBeNull();
  });
});

describe("sizes", () => {
  it("reads the same size the same way on the site and on StockX", () => {
    expect(catalogSizeKey("EU 42")).toBe("42");
    expect(catalogSizeKey("US XXS")).toBe("XXS");
    expect(catalogSizeKey("2XL")).toBe("XXL");
    expect(catalogSizeKey("xs")).toBe("XS");
  });
  it("writes a StockX size like the site: EU number for shoes, the word for clothes", () => {
    expect(stockxSizeLabel("EU 43 1/3", "US 9.5")).toBe("43 1/3");
    expect(stockxSizeLabel(null, "US XXS")).toBe("XXS");
    expect(stockxSizeLabel(null, "US 9")).toBe("US 9");
    expect(stockxSizeLabel(null, null)).toBeNull();
  });
  it("finds the style code in a SKU, never in a generated id", () => {
    expect(styleFromSku("192SU242051F-XS", "XS")).toBe("192SU242051F");
    expect(styleFromSku("b3dec86e-4bff-4240-b319-a23085f0fc8c-L", "L")).toBeNull();
    expect(styleFromSku("HQ4199-43 1/3", "43 1/3")).toBe("HQ4199");
  });
});

describe("addStockxSizes", () => {
  const site: CatalogSize[] = ["XS", "S", "M", "L", "XL", "XXL"].map((s, i) => ({ key: `v${i}`, sizeLabel: s, gtin: `19643718210${i}`, sku: `192SU242051F-${s}`, onSite: true }));
  it("adds the XXS StockX has and the site page lacks (Essentials hoodie, 26.12), first in size order", () => {
    const out = addStockxSizes(site, [
      { styleId: "192SU242051F", name: "Hoodie", imageUrl: null, variantId: "k1", sizeUs: "US XXS", sizeEu: null, gtin: null },
      { styleId: "192SU242051F", name: "Hoodie", imageUrl: null, variantId: "k2", sizeUs: "US XS", sizeEu: null, gtin: "196437182100" },
    ]);
    expect(out.map((s) => s.sizeLabel)).toEqual(["XXS", "XS", "S", "M", "L", "XL", "XXL"]);
    expect(out[0]).toEqual({ key: "stx:k1", sizeLabel: "XXS", gtin: null, sku: "192SU242051F", onSite: false });
  });
  it("keeps one entry when the barcode is already on the site under another label", () => {
    const out = addStockxSizes(site, [{ styleId: "X", name: null, imageUrl: null, variantId: "k3", sizeUs: "US 2XS", sizeEu: null, gtin: "0196437182103" }]);
    expect(out).toHaveLength(6);
  });
});

describe("modelCode", () => {
  it("drops the size some warehouse codes carry", () => {
    expect(modelCode("ID2064-36-2-3", "EU 36 2/3")).toBe("ID2064");
    expect(modelCode("BQ5453-001-23.5", "EU 23.5")).toBe("BQ5453-001");
    expect(modelCode("192SU242051F-XS", "EU XS")).toBe("192SU242051F");
  });
  it("keeps a code without size, and nothing for no code", () => {
    expect(modelCode("DV3050-300", "EU 38.5")).toBe("DV3050-300");
    expect(modelCode("HP3516", "EU 44")).toBe("HP3516");
    expect(modelCode("", "M")).toBeNull();
  });
});
