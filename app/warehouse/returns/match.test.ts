import { describe, expect, it } from "vitest";
import { fileMatchesModel } from "./match";

const file = (title: string, variant: string | null) => ({ productTitle: title, lineItems: [{ title, variantTitle: variant }] });

describe("returns desk: a barcode finds the announced return", () => {
  const model = { brand: "Nike", name: "Dunk Low Retro White Black", sizeLabel: "42.5", sizeEu: "42.5" };
  it("same model and size", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black Panda", "EU 42.5"), model)).toBe(true);
  });
  it("same model, another size", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", "EU 44"), model)).toBe(false);
  });
  it("another model", () => {
    expect(fileMatchesModel(file("Jordan 4 Retro White Cement", "EU 42.5"), model)).toBe(false);
  });
  it("size written 42 1/2", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", "42 1/2"), model)).toBe(true);
  });
  it("no size on the file: the model is enough", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", null), model)).toBe(true);
  });
});

describe("returns desk: a barcode is not another article of the same family", () => {
  const italy = { productTitle: "Nike Air Max Plus Italy (44)", lineItems: [{ title: "Nike Air Max Plus Italy (44)", variantTitle: null, sku: "STX_198727788049", gtin: "198727788049" }] };
  const leather = { brand: "Nike", name: "Nike Air Max Plus Triple Black Leather", sizeLabel: "EU 48.5", sizeEu: "48.5", gtin: "888412515141", styleCode: "AJ2029-001" };
  it("2026-12-30: an Air Max Plus leather 48.5 is not the returned Air Max Plus Italy 44", () => {
    expect(fileMatchesModel(italy, leather)).toBe(false);
    // Nor in the same size, nor when the file has no barcode.
    expect(fileMatchesModel(italy, { ...leather, sizeLabel: "EU 44", sizeEu: "44" })).toBe(false);
    expect(fileMatchesModel({ productTitle: italy.productTitle, lineItems: [{ title: "Nike Air Max Plus Italy (44)", variantTitle: null }] }, leather)).toBe(false);
  });
  it("the returned pair itself is found by its barcode, zeros aside", () => {
    expect(fileMatchesModel(italy, { brand: "Nike", name: "Whatever", sizeLabel: null, gtin: "0198727788049" })).toBe(true);
    expect(fileMatchesModel({ ...italy, lineItems: [{ title: null, variantTitle: null, sku: "STX_198727788049" }] }, { brand: null, name: "Whatever", sizeLabel: null, gtin: "198727788049" })).toBe(true);
  });
  it("a shop return: the style code of the SKU decides", () => {
    const shop = { productTitle: null, lineItems: [{ title: "Nike Air Max Plus Light Orewood Brown Cave Stone", variantTitle: "42.5", sku: "DM0032-106-42.5" }] };
    expect(fileMatchesModel(shop, { brand: "Nike", name: "Air Max Plus White", sizeLabel: "42.5", styleCode: "DM0032-106" })).toBe(true);
    expect(fileMatchesModel(shop, { brand: "Nike", name: "Nike Air Max Plus Light Orewood Brown", sizeLabel: "42.5", styleCode: "DM0032-108" })).toBe(false);
    expect(fileMatchesModel(shop, { brand: "Nike", name: "Air Max Plus White", sizeLabel: "44", styleCode: "DM0032-106" })).toBe(false);
  });
});
