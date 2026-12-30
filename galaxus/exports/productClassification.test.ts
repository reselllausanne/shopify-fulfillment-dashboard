import { describe, expect, it } from "vitest";
import { classifyGalaxusProductKind } from "@/galaxus/exports/productClassification";

describe("classifyGalaxusProductKind — Pokémon", () => {
  it("keeps sealed Pokémon product as trading cards", () => {
    expect(
      classifyGalaxusProductKind({ title: "Pokemon TCG Scarlet & Violet Booster Box", supplierKey: "stx" })
    ).toBe("tradingcard");
  });

  it("treats sized Pokémon collabs as footwear / apparel", () => {
    expect(
      classifyGalaxusProductKind({ title: "adidas Originals x Pokemon Samba OG Mewtwo", sizeRaw: "37 1/3", supplierKey: "ner" })
    ).toBe("sneakers");
    expect(
      classifyGalaxusProductKind({ title: "Puma Suede Pokémon Pikachu", sizeRaw: "EU 43", supplierKey: "stx" })
    ).toBe("sneakers");
    expect(
      classifyGalaxusProductKind({ title: "Daniel Arsham x Pokemon x Uniqlo Crystal Pokedex Tee White", sizeRaw: "M", supplierKey: "stx" })
    ).not.toBe("tradingcard");
  });
});

describe("classifyGalaxusProductKind — squishies", () => {
  it("a NeeDoh filed under StockX « toys » or « collectibles » is a fidget toy, not LEGO nor a card", () => {
    const needoh = { title: "NeeDoh Teenie Funky Pups Squishy Fidget Toy Set of 3 Multicolor", brand: "NeeDoh", supplierKey: "stx" };
    expect(classifyGalaxusProductKind({ ...needoh, breadcrumbAliases: ["toys"] })).toBe("fidget_toy");
    expect(classifyGalaxusProductKind({ ...needoh, breadcrumbAliases: ["collectibles"] })).toBe("fidget_toy");
  });

  it("real LEGO and other toys keep their kind", () => {
    expect(classifyGalaxusProductKind({ title: "LEGO Fidget Spinner Set", brand: "LEGO", breadcrumbAliases: ["toys"], supplierKey: "stx" })).toBe("lego");
    expect(classifyGalaxusProductKind({ title: "NeeDoh Nice Cube Display Case (12 Needoh Nice Cubes)", brand: "NeeDoh", breadcrumbAliases: ["toys"], supplierKey: "stx" })).toBe("lego");
  });
});
