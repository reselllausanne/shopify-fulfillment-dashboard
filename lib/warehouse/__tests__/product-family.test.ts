import { describe, expect, it } from "vitest";
import { resolveProductFamily } from "../productFamily";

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
