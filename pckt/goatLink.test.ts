import { describe, expect, it } from "vitest";
import { brandInOtherSizes, chooseGoatHit, goatSkusOf, type GoatHit } from "./goatLink";

const hit = (id: number, sku: string, title: string, extra: Partial<GoatHit> = {}): GoatHit => ({ id, sku, title, brand: "Nike", slug: null, lowest_ask: 100, ...extra });
const ours = (styleId: string, name: string, extra: object = {}) => ({ kickdbProductId: "p", styleId, name, brand: "Nike", gender: "men", ...extra });

describe("goatSkusOf", () => {
  it("spells the references as GOAT does", () => {
    expect(goatSkusOf("DZ5485-612")).toEqual(["DZ5485 612"]);
    expect(goatSkusOf("II0402-300 / II0403-300")).toEqual(["II0402 300", "II0403 300"]);
    expect(goatSkusOf("GY3599")).toEqual(["GY3599"]);
  });
  it("a reference that names a model, not a product, is no reference", () => {
    expect(goatSkusOf("1460")).toEqual([]);
    expect(goatSkusOf(null)).toEqual([]);
  });
});

describe("chooseGoatHit", () => {
  it("the same reference only", () => {
    expect(chooseGoatHit(ours("DZ5485-612", "Jordan 1 Retro"), [hit(1, "DZ5485 613", "Air Jordan 1")])).toEqual({ status: "NOT_FOUND", hit: null });
    expect(chooseGoatHit(ours("DZ5485-612", "Jordan 1 Retro"), [hit(1, "DZ5485 612", "Air Jordan 1", { brand: "Air Jordan" })])).toMatchObject({ status: "LINKED", hit: { id: 1 } });
  });
  it("another brand and another name under the same reference is another product", () => {
    expect(chooseGoatHit(ours("204501-001", "Crocs Classic Clog Black", { brand: "Crocs" }), [hit(1, "204501 001", "Leather Wallet", { brand: "Gucci" })]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("ID1234-1", "OFF-WHITE x Puma Suede", { brand: "OFF-WHITE" }), [hit(1, "ID1234 1", "Puma Suede 'Off-White'", { brand: "Puma" })]).status).toBe("LINKED");
  });
  it("one reference, two articles: the set is not the hoodie, the special box is not the pair", () => {
    const hoodie = hit(1, "FD8453 568", "Nike x NOCTA Tech Fleece Full Zip Hoodie 'Palest Purple'", { product_type: "tops" });
    expect(chooseGoatHit(ours("FD8453-568/FD8460-568", "Nike x NOCTA Tech Fleece Hoodie & Pants Set Palest Purple"), [hoodie]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("FD8453-568/FD8460-568", "Nike x NOCTA Tech Fleece Hoodie Palest Purple"), [hoodie]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("FD8453-568", "Nike x NOCTA Tech Fleece Hoodie Palest Purple"), [hoodie]).status).toBe("LINKED");
    const seoul = hit(2, "DM7708 100", "Nike Dunk Low 'Seoul'", { product_type: "sneakers" });
    expect(chooseGoatHit(ours("DM7708-100", "Nike Dunk Low Seoul (Special Gift)"), [seoul]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("DM7708-100", "Nike Dunk Low Seoul (Friends & Family)"), [seoul]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("DM7708-100", "Nike Dunk Low Seoul"), [seoul]).status).toBe("LINKED");
    expect(chooseGoatHit(ours("M990GL6-2E", "New Balance 990v6 Grey (Wide)", { brand: "New Balance" }), [hit(3, "M990GL6 2E", "New Balance 990v6 'Grey'", { brand: "New Balance" })]).status).toBe("OTHER_PRODUCT");
    expect(chooseGoatHit(ours("329423-001", "Nike Air Force 1 Low 112 Pack"), [hit(4, "329423 001", "Nike Air Force 1 Low '112'")]).status).toBe("LINKED");
  });
  it("of two twins: our size chart, then a pair on sale, then the cheapest", () => {
    const p = ours("II0402-300/II0403-300", "Nike Sabrina 4 (Women's)", { gender: "women" });
    const shoe = { product_type: "sneakers" };
    const rows = [hit(1, "II0402 300", "Nike Sabrina 4", { lowest_ask: 20, ...shoe }), hit(2, "II0403 300", "Nike Wmns Sabrina 4 EP", { lowest_ask: 0, ...shoe }), hit(3, "II0403 300", "Nike Wmns Sabrina 4", { lowest_ask: 90, ...shoe })];
    expect(chooseGoatHit(p, rows).hit?.id).toBe(3);
  });
});

it("brands in British or Italian sizes", () => {
  expect(["Prada", "Dr. Martens", "Louis Vuitton", "Bottega Veneta"].every(brandInOtherSizes)).toBe(true);
  expect(["Nike", "Jordan", "ASICS", "New Balance", null].some(brandInOtherSizes)).toBe(false);
});
