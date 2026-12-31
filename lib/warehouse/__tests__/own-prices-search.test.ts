import { describe, expect, it } from "vitest";
import { searchWords } from "../ownPrices";

describe("search of our own prices", () => {
  it("compares without accents nor capitals, word by word", () => {
    expect(searchWords("Pokémon Mini TIN")).toEqual(["pokemon", "mini", "tin"]);
    expect(searchWords("  Arc'teryx  Bêta ")).toEqual(["arc'teryx", "beta"]);
    expect(searchWords("àáâãäåçèéêëìíîïñòóôõöùúûüýÿ")).toEqual(["aaaaaaceeeeiiiinooooouuuuyy"]);
    expect(searchWords("Poke\u0301mon")).toEqual(["pokemon"]);
    expect(searchWords(null)).toEqual([]);
  });
  it("escapes the LIKE signs", () => {
    expect(searchWords("50% a_b")).toEqual(["50\\%", "a\\_b"]);
  });
});
