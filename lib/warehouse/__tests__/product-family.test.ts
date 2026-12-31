import { describe, expect, it } from "vitest";
import { effectiveFamily } from "../familyFilter";
import { PRODUCT_FAMILIES, levelFamiliesFor, resolveProductFamily } from "../productFamily";

describe("product family (W-54)", () => {
  it("reads Pokémon, games and shoes", () => {
    expect(resolveProductFamily({ brand: "The Pokemon Company", name: "Elite Trainer Box" })).toBe("POKEMON");
    expect(resolveProductFamily({ brand: "Pokémon", name: "Booster Display", sizeLabel: "One Size" })).toBe("POKEMON");
    expect(resolveProductFamily({ brand: "LEGO", name: "Star Wars" })).toBe("GOODS");
    expect(resolveProductFamily({ brand: "Nike", name: "Dunk Low", sizeLabel: "42" })).toBe("SHOES");
  });
  it("reads clothing from a letter size or the name, never from a sneaker colourway", () => {
    expect(resolveProductFamily({ brand: "Essentials", name: "Hoodie", sizeLabel: "M" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "Nike", name: "Tech Fleece", sizeLabel: "XL" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "Supreme", name: "Box Logo Beanie" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "Nike", name: "Dunk Low Varsity Jacket", sizeLabel: "42" })).toBe("SHOES");
  });
  it("keeps sized collaborations with the shoes and lets a manual value win", () => {
    expect(resolveProductFamily({ brand: "adidas", name: "Campus Pokemon", sizeLabel: "EU 42" })).toBe("SHOES");
    expect(resolveProductFamily({ brand: "adidas", name: "LEGO Superstar", sizeEu: "36 2/3" })).toBe("SHOES");
    expect(resolveProductFamily({ brand: "Nike", name: "Dunk", sizeLabel: "42", override: "GOODS" })).toBe("GOODS");
  });
});

describe("product family — anything that is not proven a shoe is « Jeux & divers »", () => {
  it("sends games, card accessories, consoles and bags to goods", () => {
    expect(resolveProductFamily({ brand: "Arcane Tinmen ApS", name: "Card Drawers: Dragon Shield - Fortress - 4 Drawers - Horizontal - White" })).toBe("GOODS");
    expect(resolveProductFamily({ brand: "Meta", name: "Meta Quest 3 512GB" })).toBe("GOODS");
    expect(resolveProductFamily({ brand: "Sprayground", name: "Sprayground Drip Check Shark Backpack Black/Grey Checker", sizeLabel: "US US" })).toBe("GOODS");
    expect(resolveProductFamily({ brand: "Sprayground", name: "Sprayground Lights Out Sharks In Paris Backpack Multicolor" })).toBe("GOODS");
    expect(resolveProductFamily({ brand: "Some Brand", name: "Mystery item" })).toBe("GOODS");
  });
  it("keeps sneakers without a usable size with the shoes (brand or footwear word)", () => {
    expect(resolveProductFamily({ brand: "New Balance", name: "New Balance 1906 White Red Donna", sizeLabel: "Unique" })).toBe("SHOES");
    expect(resolveProductFamily({ brand: null, name: "ASICS SportStyle Shoes Gel-1130 - 88630 (39)" })).toBe("SHOES");
    expect(resolveProductFamily({ brand: "Hoka One One", name: "Clifton 10 Birch Alabaster (Women's)", sizeLabel: "US US W 7.5" })).toBe("SHOES");
    expect(resolveProductFamily({ brand: "Crocs", name: "Crocs Classic Clog Lightning McQueen", sizeLabel: "EU 39-40" })).toBe("CROCS");
    expect(resolveProductFamily({ brand: null, name: "Crocs Echo Storm Tundra", sizeLabel: "EU 41-42" })).toBe("CROCS");
    expect(resolveProductFamily({ brand: "Birkenstock", name: "Boston Clog Taupe", sizeLabel: "EU 41-42" })).toBe("SHOES");
  });
  it("reads clothing written « US US S » and a cagoule", () => {
    expect(resolveProductFamily({ brand: "Nike", name: "Nike Everyday Elevated Socks 3 Pairs Black", sizeLabel: "38-42" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "SKIMS", name: "SKIMS x TNF Refina Bodysuit Cocoa", sizeLabel: "US US S" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "Nike", name: "Nike Pro THERMA-FIT Hyperwarm Hood Black/White", sizeLabel: "US US" })).toBe("APPAREL");
  });
});

describe("Crocs have their own levels (2026-12-29)", () => {
  const crocs = { brand: "Crocs", name: "Crocs Classic Clog Lightning McQueen", sizeLabel: "EU 42-43" };
  it("keeps them with the shoes until a level is marked Crocs", () => {
    expect(effectiveFamily(crocs, new Set(["SHOES", "APPAREL"]))).toBe("SHOES");
    expect(effectiveFamily(crocs, new Set(["SHOES", "CROCS"]))).toBe("CROCS");
  });
  it("sends Crocs to a shoe level when theirs are full, never a shoe to a Crocs level", () => {
    expect(levelFamiliesFor("CROCS")).toEqual(["CROCS", "SHOES"]);
    for (const f of PRODUCT_FAMILIES.filter((x) => x !== "CROCS" && x !== "GOODS")) expect(levelFamiliesFor(f)).toEqual([f]);
  });
  it("games and other goods take their own levels first, then the general stock (2026-12-30)", () => {
    expect(levelFamiliesFor("GOODS")).toEqual(["GOODS", "SHOES"]);
    expect(resolveProductFamily({ brand: "NeeDoh", name: "NeeDoh Nice Ice Baby Squishy Fidget Toy Set of 4", sizeLabel: null })).toBe("GOODS");
  });
  it("reads Crocs clothing and shoes with a plain size as what they are", () => {
    expect(resolveProductFamily({ brand: "Crocs", name: "Crocs Socks 3 Pack", sizeLabel: "38-42" })).toBe("APPAREL");
    expect(resolveProductFamily({ brand: "Salehe Bembury x Crocs", name: "Pollex Clog", sizeLabel: "39" })).toBe("CROCS");
    expect(resolveProductFamily({ ...crocs, override: "SHOES" })).toBe("SHOES");
  });
});
