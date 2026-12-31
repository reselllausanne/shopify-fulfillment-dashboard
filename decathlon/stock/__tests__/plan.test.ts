import { describe, expect, it } from "vitest";
import { importErrors, orderPages } from "../api";
import { assignPages, brandVerdict, decathlonSku, diffOffers, eanForms, pageOf, planDecathlonOffers, skuForms, type OfferState, type StockRow } from "../plan";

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
  const target = (key: string, qty: number, priceChf = 143) => ({ sku: decathlonSku(key), gtinKey: key, ean: "0194955123456", visible: true, name: "x", sizeLabel: null, owner: null, qty, priceChf, payoutChf: 108, warehousePriceChf: 97 });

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
    const p12 = { ean: "194955123456", category: "Sneakers", page: "a" };
    const p13 = { ean: "0194955123456", category: "Sneakers", page: "b" };
    expect(orderPages([p12, { ...p13, category: "DO NOT USE Shoes" }])).toEqual(["194955123456", "0194955123456"]);
    expect(orderPages([p12, p13])).toEqual(["0194955123456", "194955123456"]);
    // The same page under both spellings is one page.
    expect(orderPages([p12, { ...p13, page: "a" }])).toEqual(["0194955123456"]);
    expect(orderPages([])).toEqual([]);
  });

  it("reads the refused lines", () => {
    expect([...importErrors('sku;product-id;error-line;error-message\nWHS_1;1;2;"The product does not exist"\n')]).toEqual([["WHS_1", "The product does not exist"]]);
  });
});

describe("two product pages for one barcode", () => {
  const A = "WHS_194955123456";
  const B = "WHS_0194955123456";
  const state = (sku: string, ean: string, productStatus: string, stock: number | null = null): [string, OfferState] => [sku, { sku, ean, productStatus, stock, price: 143 }];

  it("each page has its own offer code, a 13-digit barcode has one", () => {
    expect(skuForms("194955123456")).toEqual([A, B]);
    expect(skuForms("4550456789012")).toEqual(["WHS_4550456789012"]);
  });

  it("goes to the other page when the first is hidden, and stays on the one that sells", () => {
    const states = new Map([state(A, "0194955123456", "HIDDEN", 2)]);
    expect(pageOf(states, "194955123456")?.sku).toBe(A);
    expect(assignPages(states, "194955123456", ["0194955123456", "194955123456"])).toMatchObject([{ sku: B, ean: "194955123456" }]);
    const { targets, excluded } = planDecathlonOffers({ rows: [row()], states });
    expect(targets).toMatchObject([{ sku: B, ean: "194955123456", visible: true, qty: 2 }]);
    expect(excluded).toEqual([]);
    // One offer sells at a time: the hidden one goes to zero in the same import.
    expect(diffOffers(targets, states).map((w) => [w.sku, w.qty])).toEqual([[A, 0], [B, 2]]);
    states.set(...state(B, "194955123456", "KNOWN", 2));
    states.set(...state(A, "0194955123456", "KNOWN", 0));
    expect(pageOf(states, "194955123456")?.sku).toBe(B);
  });

  it("both hidden: the offer waits on the first, said as not on sale", () => {
    const states = new Map([state(A, "0194955123456", "HIDDEN", 0), state(B, "194955123456", "HIDDEN", 2)]);
    const { targets, excluded } = planDecathlonOffers({ rows: [row()], states });
    expect(targets).toMatchObject([{ sku: A, visible: false, qty: 2 }]);
    expect(excluded.map((e) => e.reason)).toEqual(["HIDDEN"]);
  });

  it("a code tied to a page keeps it whatever order the pages come in", () => {
    const states = new Map([state(A, "0194955123456", "KNOWN", 1)]);
    expect(assignPages(states, "194955123456", ["194955123456", "0194955123456"])).toMatchObject([{ sku: B, ean: "194955123456" }]);
    expect(states.get(A)?.ean).toBe("0194955123456");
    expect(assignPages(states, "194955123456", ["194955123456", "0194955123456"])).toEqual([]);
    // Refused once as unknown, found again later.
    states.set(...state(A, "0194955123456", "UNKNOWN"));
    expect(assignPages(states, "194955123456", ["0194955123456"])).toMatchObject([{ sku: A, productStatus: "KNOWN" }]);
  });
});
