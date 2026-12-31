import { describe, expect, it, vi } from "vitest";

vi.mock("@/shopify/catalog/graphql", () => ({}));
vi.mock("@/shopify/restock/createProductFullFlow", () => ({}));
import { pageCarriesArticle, pickVariantBySize, sizeTitlesMatch } from "./shopifyExistingProduct";

const page = (...titles: string[]) => titles.map((title) => ({ variantId: title, title, sku: null, barcode: null, price: null, inventoryItemId: null }));
const LETTERS = page("XXS", "XS", "S", "M", "L", "XL", "XXL");

describe("the size of a page for a pair in hand", () => {
  it("reads letter sizes as whole words (2026-12-22: a BAPE M and an Essentials XXL went on sale as S)", () => {
    for (const z of ["XXS", "XS", "S", "M", "L", "XL", "XXL"]) {
      expect(pickVariantBySize(LETTERS, null, `US ${z}`)?.title).toBe(z);
      expect(pickVariantBySize(LETTERS, z, null)?.title).toBe(z);
    }
    expect(pickVariantBySize(LETTERS, null, "US 2XL")?.title).toBe("XXL");
  });
  it("a product without sizes (StockX size US) never lands on S, only on a page with one variant", () => {
    expect(pickVariantBySize(LETTERS, null, "US")).toBeNull();
    expect(pickVariantBySize(page("One Size"), null, "US")?.title).toBe("One Size");
    expect(pickVariantBySize(page("Default Title"), null, "US")?.title).toBe("Default Title");
  });
  it("shoe sizes as before", () => {
    const shoes = page("40", "40.5", "41 1/3", "42");
    expect(pickVariantBySize(shoes, "EU 40.5", null)?.title).toBe("40.5");
    expect(pickVariantBySize(shoes, "41 1/3", null)?.title).toBe("41 1/3");
    expect(pickVariantBySize(shoes, "43", null)).toBeNull();
    expect(sizeTitlesMatch("S / Black", "S")).toBe(true);
    expect(sizeTitlesMatch("One Size", "one size")).toBe(true);
  });
});

describe("the page belongs to the article", () => {
  const mewtwo = { slug: "30th-celebration-mewtwo-figure-collection", styleCode: "PRE.Pokemon30thCelebrationFigureCollectionMewtwo.EN" };
  it("refuses the jersey answered for a Pokémon box", () => {
    expect(pageCarriesArticle({ handle: "nike-x-jacquemus-x-france-pre-match-jersey", skus: ["IH1676-480-XS", "IH1676-480-S"] }, mewtwo)).toBe(false);
  });
  it("takes the StockX address or the reference in a SKU", () => {
    expect(pageCarriesArticle({ handle: mewtwo.slug, skus: [] }, mewtwo)).toBe(true);
    expect(pageCarriesArticle({ handle: "other", skus: ["ner:DD1503-801-38.5"] }, { slug: "x", styleCode: "DD1503-801" })).toBe(true);
    expect(pageCarriesArticle({ handle: "other", skus: ["1-2"] }, { slug: "x", styleCode: "1" })).toBe(false);
  });
});
