import { describe, expect, it } from "vitest";
import { parseShoeSize, sortSizesForExchange } from "@/shopify/returns/exchangeSizeOrder";

const sizes = ["40", "41", "42", "42.5", "43", "44"].map((s) => ({ optionLabel: `Taille: ${s}` }));

describe("parseShoeSize", () => {
  it("reads EU sizes, including half sizes", () => {
    expect(parseShoeSize("Taille: 42.5")).toBe(42.5);
    expect(parseShoeSize("42,5")).toBe(42.5);
    expect(parseShoeSize("35.5")).toBe(35.5);
    expect(parseShoeSize("")).toBeNull();
  });
});

describe("sortSizesForExchange", () => {
  it("puts the sizes nearest the ordered one first", () => {
    expect(sortSizesForExchange(sizes, "42").map((s) => s.optionLabel)).toEqual([
      "Taille: 42",
      "Taille: 42.5",
      "Taille: 41",
      "Taille: 43",
      "Taille: 40",
      "Taille: 44",
    ]);
  });

  it("when the pair is too small, bigger sizes come first", () => {
    const labels = sortSizesForExchange(sizes, "42", "SIZE_TOO_SMALL").map((s) => s.optionLabel);
    expect(labels.slice(0, 3)).toEqual(["Taille: 42.5", "Taille: 43", "Taille: 44"]);
  });

  it("when the pair is too large, smaller sizes come first", () => {
    const labels = sortSizesForExchange(sizes, "42", "SIZE_TOO_LARGE").map((s) => s.optionLabel);
    expect(labels.slice(0, 2)).toEqual(["Taille: 41", "Taille: 40"]);
  });
});
