import { describe, expect, it } from "vitest";
import { importErrors, pickEan } from "../api";
import { brandVerdict, decathlonSku, diffOffers, eanForms, planDecathlonOffers, type OfferState, type StockRow } from "../plan";

const row = (over: Partial<StockRow> = {}): StockRow => ({ gtinKey: "194955123456", gtin: "0194955123456", name: "Nike Air Force 1 White", brand: "Nike", sizeLabel: "42", qty: 2, priceChf: 97, nextOwner: null, ...over });
const known = (key: string, over: Partial<OfferState> = {}): [string, OfferState] => [decathlonSku(key), { sku: decathlonSku(key), ean: "0194955123456", productStatus: "KNOWN", stock: null, price: null, ...over }];

describe("what may be sold on Decathlon", () => {
  it("one offer per barcode, with the warehouse quantity", () => {
    const { targets, excluded } = planDecathlonOffers({ rows: [row()], states: new Map([known("194955123456")]) });
    expect(excluded).toEqual([]);
    expect(targets).toMatchObject([{ sku: "WHS_194955123456", ean: "0194955123456", qty: 2, warehousePriceChf: 97 }]);
    expect(targets[0].payoutChf).toBeGreaterThan(97);
  });

  it("holds back the pair just sold there until the warehouse has counted it", () => {
    const states = new Map([known("194955123456")]);
    expect(planDecathlonOffers({ rows: [row({ qty: 1 })], states, soldNotCounted: new Map([["194955123456", 1]]) }).targets[0].qty).toBe(0);
    expect(planDecathlonOffers({ rows: [row({ qty: 1 })], states, soldNotCounted: new Map([["194955123456", 3]]) }).targets[0].qty).toBe(0);
  });

  it("says why the others are not", () => {
    const states = new Map([known("1"), known("2"), known("3"), known("4")]);
    const { targets, excluded } = planDecathlonOffers({
      rows: [row({ gtinKey: "1", name: "adidas Samba", brand: null }), row({ gtinKey: "2", name: "UGG Tazz", brand: "UGG" }), row({ gtinKey: "3", priceChf: null }), row({ gtinKey: "4", priceChf: 390 }), row({ gtinKey: "5" }), row({ gtinKey: "6", qty: 0 })],
      states,
    });
    expect(targets).toEqual([]);
    expect(excluded.map((e) => e.reason)).toEqual(["ADIDAS", "BRAND", "NO_PRICE", "OVER_CAP", "NOT_IN_CATALOGUE"]);
  });

  it("adidas stays out whatever the brand field says", () => {
    expect(brandVerdict({ name: "Yeezy Slide Bone", brand: "Nike" })).toBe("ADIDAS");
    expect(brandVerdict({ name: "Campus 00s", brand: "adidas" })).toBe("ADIDAS");
    expect(brandVerdict({ name: "Onitsuka Tiger Mexico 66", brand: "ASICS" })).toBe("ONITSUKA");
    expect(brandVerdict({ name: "Jordan 4 Retro Bred", brand: null })).toBeNull();
    expect(brandVerdict({ name: "Pokémon box", brand: null })).toBe("BRAND");
  });
});

describe("what is written", () => {
  const target = (key: string, qty: number, priceChf = 143) => ({ sku: decathlonSku(key), gtinKey: key, ean: "0194955123456", name: "x", sizeLabel: null, owner: null, qty, priceChf, payoutChf: 108, warehousePriceChf: 97 });

  it("only what changed, fewer pairs first", () => {
    const states = new Map([known("1", { stock: 2, price: 143 }), known("2", { stock: 3, price: 143 }), known("3", { stock: 1, price: 150 }), known("4")]);
    const writes = diffOffers([target("1", 2), target("2", 1), target("3", 1), target("4", 5)], states);
    expect(writes.map((w) => [w.sku, w.qty])).toEqual([[decathlonSku("2"), 1], [decathlonSku("3"), 1], [decathlonSku("4"), 5]]);
  });

  it("an offer with nothing left behind it goes to zero, once", () => {
    const states = new Map([known("1", { stock: 2, price: 143 }), known("2", { stock: 0, price: 143 })]);
    expect(diffOffers([], states)).toEqual([{ sku: decathlonSku("1"), ean: "0194955123456", qty: 0, priceChf: 143 }]);
    expect(diffOffers([target("9", 0)], new Map([known("9")]))).toEqual([]);
  });
});

describe("Mirakl's formats", () => {
  it("asks for both spellings of a 12-digit barcode and prefers a live family, then 13 digits", () => {
    expect(eanForms("194955123456")).toEqual(["0194955123456", "194955123456"]);
    expect(eanForms("4550456789012")).toEqual(["4550456789012"]);
    expect(pickEan([{ ean: "194955123456", category: "Sneakers" }, { ean: "0194955123456", category: "DO NOT USE Shoes" }])).toBe("194955123456");
    expect(pickEan([{ ean: "194955123456", category: "Sneakers" }, { ean: "0194955123456", category: "Sneakers" }])).toBe("0194955123456");
    expect(pickEan([])).toBeNull();
  });

  it("reads the refused lines", () => {
    expect([...importErrors('sku;product-id;error-line;error-message\nWHS_1;1;2;"The product does not exist"\n')]).toEqual([["WHS_1", "The product does not exist"]]);
  });
});
