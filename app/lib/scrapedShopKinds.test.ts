import { describe, expect, it } from "vitest";
import { galaxusAssortmentBlockReason } from "@/galaxus/exports/assortmentPolicy";
import { buildMasterRowsFromCandidates, buildSpecsRowsFromCandidates } from "@/galaxus/exports/masterSpecsFeed";
import { companysKind, galaxusSizes, tallyKind } from "./scrapedShopKinds";

const companys = (title: string, modelGroup: string | null = null, gender = "FEMALE") => companysKind({ title, modelGroup, gender });
const tally = (title: string, family: string | null = null) => tallyKind({ title, family });
const sizes = (list: string[], kind: Parameters<typeof galaxusSizes>[1]) => [...galaxusSizes(list, kind).values()];

describe("the category of a garment (real titles, 28.12.2026)", () => {
  it.each([
    ["KAamber Bluse", "Bluse", "blouse"], ["PheifferIW Denim Rock", "Rock", "skirt"], ["CUleona Leopardenkleid", "Kleid", "dress"],
    ["IHKATE Blazer", "Blazer", "suit"], ["IHERIN Jeans", "Jeans", "jeans"], ["MiraMW Kurzer Trenchcoat", "Mantel", "coat"],
    ["IHLIMA Overall", "Overall", "jumpsuit"], ["IHMAFA Cardigan", "Cardigan", "pullover"], ["EvalynnPW Anzughose", "Hose", "suit"],
    // the title corrects the shop's own group
    ["KAmilia Leinenhemd", "Kleid", "hemd"], ["Kurzarm T-Shirt", "Bluse", "tshirt"], ["MilaSZ Polo Pullover", "Poloshirt", "pullover"],
    ["CUagga Sweat Shorts", "Shorts", "shorts"], ["CUreba Jeans Hemd", "Hemd", "hemd"], ["MarleeGZ short Stiefel", "Stiefel", "boots"],
    // … and the group speaks when the title does not
    ["SaralinPW", "Tasche", "handbag"], ["22 THE PINSTRIPED SHIRT", "Hemd", "hemd"], ["KAsakura Flared mit Vordertaschen", "Hose", "trousers"],
    // nothing we could name honestly, or nothing Galaxus wants
    ["IAPALOMA Bademode", "Bademode", null], ["PerniSZ Schlüsselring", "Schlüsselring", null], ["CeliiahPW", null, null],
  ])("Companys: %s", (title, group, kind) => expect(companys(title, group)).toBe(kind));
  it("tells men's goods apart", () => {
    expect(companys("MAswimmer Bademode", "Bademode", "MALE")).toBe("swim_trunks");
    expect(companys("MAelgin Tasche", "Tasche", "MALE")).toBe("bag");
    expect(companys("MARowdy Schuhe", "Schuhe", "MALE")).toBe("halbschuhe");
  });
  it.each([
    ["Schwarzes Minikleid aus Samt", "dress"], ["Schwarze Jacke mit Kunstfell", "light_jacket"], ["High Waist Denim Shorts mit Pailletten", "shorts"],
    ["Goldene Ohringe mit Herzen", "earrings"], ["Schwarzes Bralet aus Strick", "bra"], ["Karierte Pyjama-Style Hose", "trousers"],
    ["Braune Baseballmütze", "cap"], ["Gürtel mit Ösen", "belt"], ["Schwarzer taillierter Skort-Playsuit", "jumpsuit"],
    ["Goldene Brillenkette", null], ["Einhorn-Tasse", null], ["Silberfarbene Geldbörse", null], ["Set aus 3 Haarklammern", null],
    ["Set aus Kreuz-Ohrringen, Halskette & Ring (gold)", null], ["Barock Emma", null],
  ])("Tally Weijl: %s", (title, kind) => expect(tally(title)).toBe(kind));
  it("falls back on the family of the article", () => expect(tally("Blaue Emma Boyfriend", "SDDEPA")).toBe("jeans"));
});

describe("sizes", () => {
  it("keeps waist and length in inches", () => expect(sizes(["25/32", "26/34", "34/34"], "jeans")).toEqual(["25/32", "26/34", "34/34"]));
  it("sends the normal leg length under the size alone, never the others", () => {
    expect(sizes(["46/82", "48/82", "48/87"], "trousers")).toEqual(["46", "48", null]);
    expect(sizes(["M/32", "M/34", "M/30"], "trousers")).toEqual(["M", null, null]);
    expect(sizes(["34/LONG", "34/XLONG", "34/REGULAR"], "trousers")).toEqual([null, null, "34"]);
    expect(sizes(["34/LONG", "36/LONG"], "trousers")).toEqual(["34", "36"]);
  });
  it("never gives two offers of an article the same size", () => {
    expect(sizes(["34/32", "34"], "skirt")).toEqual([null, "34"]);
    expect(sizes(["XXXL", "3XL"], "suit")).toEqual([null, "3XL"]);
  });
  it("writes the others the way Galaxus does", () => {
    expect(sizes(["85/S", "115/XXL"], "belt")).toEqual(["85", "115"]);
    expect(sizes(["S/80 CM", "75 CM"], "belt")).toEqual(["80", "75"]);
    expect(sizes(["7,5", "ONE"], "gloves")).toEqual(["7.5", "One Size"]);
    expect(sizes(["34/36", "38/40"], "light_jacket")).toEqual(["34/36", "38/40"]);
    expect(sizes(["XS/S", "OS", ""], "tshirt")).toEqual(["XS/S", "One Size", null]);
  });
});

describe("the Galaxus file", () => {
  const variant = (kind: string, size: string, supplierVariantId = "cpy_5715753246708") => ({
    supplierVariantId, gtin: "5715753246708", supplierSku: "1-2", supplierBrand: "Ichi", supplierProductName: "IHKATE", stock: 2,
    supplierProductType: `kind:${kind}`, supplierGender: "women", supplierColorway: "Blue", sizeRaw: size, images: ["https://x.ch/a.jpg"],
    manualNote: JSON.stringify({ descriptionText: "Ein Blazer. Material: Wolle.", material: "100% Wolle" }),
  });
  const candidate = (v: ReturnType<typeof variant>) =>
    [{ mapping: { gtin: v.gtin, supplierKey: "cpy" }, variant: v, product: null, providerKey: "CPY_5715753246708", gtin: v.gtin, sellPriceExVat: 60 }];
  it("carries the official category, the size field of that category, the shop's text and the fabric", () => {
    const c = candidate(variant("suit", "38"));
    expect(buildMasterRowsFromCandidates(c, new Map([["cpy_5715753246708", 1]]), false, false, new Map())[0]).toMatchObject({
      ProductCategory: "Mode > Alles in Mode > Bekleidung > Anzüge", LongDescription_de: "Ein Blazer. Material: Wolle.",
    });
    const specs = Object.fromEntries(buildSpecsRowsFromCandidates(c).map((r) => [r.SpecificationKey, r.SpecificationValue]));
    expect(specs).toMatchObject({ "Suit size": "38", "Clothing size": "38", Material: "100% Wolle", "Target group": "women" });
  });
  it("never sends an article without category as sneakers", () => {
    for (const supplierKey of ["cpy", "tly"]) {
      const v = { ...variant("unknown", "38"), supplierVariantId: `${supplierKey}_1` };
      expect(galaxusAssortmentBlockReason({ ...v, supplierKey, title: "Top", brand: "Ichi", purchasePriceExVatChf: 60 })).toBe("non_fashion");
      expect(galaxusAssortmentBlockReason({ ...v, supplierKey, supplierProductType: "kind:skirt", title: "Rock", brand: "Ichi", purchasePriceExVatChf: 60 })).toBeNull();
    }
  });
});
