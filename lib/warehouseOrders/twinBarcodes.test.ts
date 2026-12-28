import { describe, expect, it } from "vitest";
import { twinLinks } from "./twinBarcodes";

const order = { gtin: "198485453142", productName: "Nike A'ja Wilson A'One Pink A'ura (Women's) (42.5)" };
const cat = { gtin: "0198485453142", styleId: "FZ8605-601/FZ8606-601", sizeEu: "42.5" };
const item = { id: "i1", brand: "Nike", styleCode: "FZ8606-601", size: "EU 42.5" };

describe("twinLinks", () => {
  it("links the order's barcode to the article of the same reference and size", () => {
    expect(twinLinks([order], [cat], [item, { ...item, id: "i2", size: "EU 43" }])).toEqual([{ itemId: "i1", gtin: "198485453142" }]);
  });
  it.each([
    ["another size", [order], [cat], [{ ...item, size: "EU 42" }]],
    ["another reference", [order], [cat], [{ ...item, styleCode: "FZ8605-702" }]],
    ["an order that says another size", [{ ...order, productName: "Nike A'One (43)" }], [cat], [item]],
    ["two articles that fit", [order], [cat], [item, { ...item, id: "i2" }]],
    ["a barcode the catalogue gives to two sizes", [order], [cat, { ...cat, sizeEu: "43" }], [item]],
    ["a barcode the catalogue does not know", [order], [], [item]],
    ["a brand whose barcodes are shifted by a size", [order], [cat], [{ ...item, brand: "HOKA" }]],
    ["an article without size", [order], [{ ...cat, sizeEu: null }], [{ ...item, size: null }]],
  ])("not %s", (_n, o, c, i) => expect(twinLinks(o, c, i)).toEqual([]));
});
