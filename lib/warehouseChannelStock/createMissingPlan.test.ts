import { describe, expect, it } from "vitest";
import {
  buildDataListing,
  categoryOf,
  creationDue,
  euSizeOf,
  groupKeyOf,
  kindOf,
  optionValueOf,
  parseUsSize,
  titleOf,
  type MissingArticle,
} from "./createMissingPlan";

const article = (over: Partial<MissingArticle>): MissingArticle => ({
  gtinKey: "1",
  gtin: "1",
  name: "Puma Bella UT Classic Silver Mist",
  brand: "Puma",
  styleCode: "404620-08",
  colorway: null,
  sizeLabel: "40.5",
  sizeEu: null,
  sizeUs: null,
  imageUrl: "https://img.example/a.jpg",
  kickdbVariantId: null,
  qty: 1,
  priceChf: 77.78,
  owner: "NER",
  enrichName: null,
  enrichBrand: null,
  enrichImages: [],
  ...over,
});

describe("sizes", () => {
  it("reads EU sizes as written, never converts", () => {
    expect(euSizeOf({ sizeEu: null, sizeLabel: "36 2/3" })).toBe("36 2/3");
    expect(euSizeOf({ sizeEu: null, sizeLabel: "EU 42" })).toBe("42");
    expect(euSizeOf({ sizeEu: null, sizeLabel: "39,5" })).toBe("39.5");
    expect(euSizeOf({ sizeEu: null, sizeLabel: "Shoe Size 45" })).toBe("45");
    expect(euSizeOf({ sizeEu: null, sizeLabel: "US 7" })).toBeNull();
    expect(euSizeOf({ sizeEu: null, sizeLabel: "Unique" })).toBeNull();
    expect(parseUsSize("US US W 6.5")).toEqual({ us: "6.5", women: true });
  });
});

describe("kind and category", () => {
  it("tells shoes, socks, apparel and cards apart", () => {
    expect(kindOf({ name: "Puma RPT-2", brand: "Puma", sizeLabel: "45" })).toBe("shoes");
    expect(kindOf({ name: "Nike Everyday Elevated", brand: "Nike", sizeLabel: "EU 43-46" })).toBe("socks");
    expect(kindOf({ name: "The North Face Nimble Veste à capuche", brand: "The North Face", sizeLabel: "S" })).toBe("apparel");
    expect(kindOf({ name: "Pokémon – Mega Evolution – 30th Celebration", brand: "The Pokémon Company", sizeLabel: "Sprache: Französisch" })).toBe("cards");
    // A letter size written « US M » is clothing, even from a footwear brand.
    expect(kindOf({ name: "Nike Dri-FIT Park III Red", brand: "Nike", sizeLabel: "US M" })).toBe("apparel");
    // « Display » counts only as a word: a booster display is cards, a DisplayPort cable is not.
    expect(kindOf({ name: "Pokémon – Mega Evolution – Booster Display", brand: "Pokémon", sizeLabel: "Unique" })).toBe("cards");
    expect(kindOf({ name: "NONAME Câble de raccordement DisplayPort 5,0 m", brand: "NONAME", sizeLabel: "Unique" })).toBe("other");
  });

  it("keeps a footwear brand a shoe when the label lost the size (no sizeless « collectible » sneaker)", () => {
    expect(kindOf({ name: "New Balance 1906 White Red Donna", brand: "New Balance", sizeLabel: "Unique" })).toBe("shoes");
    expect(kindOf({ name: "New Balance buty sportowe skóra naturalna czarny", brand: "New Balance", sizeLabel: "Unique" })).toBe("shoes");
  });

  it("maps to the store's taxonomy and types", () => {
    expect(categoryOf("shoes", "Puma RPT-2")).toMatchObject({ categoryId: "gid://shopify/TaxonomyCategory/aa-8-8", productType: "Sneakers" });
    expect(categoryOf("socks", "Nike socks")).toMatchObject({ categoryId: "gid://shopify/TaxonomyCategory/aa-1-18", productType: "Streetwear" });
    expect(categoryOf("apparel", "TNF Nimble Veste")).toMatchObject({ categoryId: "gid://shopify/TaxonomyCategory/aa-1-1-8-2" });
    expect(categoryOf("cards", "Pokémon UPC").productType).toBe("Collectibles");
    // Headwear goes to the caps and beanies categories, not to generic clothing.
    expect(categoryOf("apparel", "The North Face Dock Worker Recycled Beanie Hat")).toMatchObject({ categoryId: "gid://shopify/TaxonomyCategory/aa-2-17-2", productType: "Streetwear" });
    expect(categoryOf("apparel", "New Era 9Forty Cap NY Yankees").categoryId).toBe("gid://shopify/TaxonomyCategory/aa-2-17-1");
    expect(categoryOf("apparel", "Carhartt WIP Acrylic Watch Hat").categoryId).toBe("gid://shopify/TaxonomyCategory/aa-2-17");
    // « cap » and « hat » only as whole words: « Captain America What If » is a T-shirt.
    expect(categoryOf("apparel", "Marvel Captain America What If Tee").categoryId).not.toContain("aa-2-17");
  });

  it("groups one model on one page", () => {
    expect(groupKeyOf({ styleCode: "1203a899-103", name: "x", brand: null })).toBe(groupKeyOf({ styleCode: "1203A899 103", name: "y", brand: null }));
  });

  it("gives sock ranges and letter sizes an option, a game none", () => {
    expect(optionValueOf(article({ sizeLabel: "EU 35-37.5" }), "socks")).toBe("35-37.5");
    expect(optionValueOf(article({ sizeLabel: "S" }), "apparel")).toBe("S");
    // Shelf labels as the warehouse holds them (BAPE tee « US M », Nike socks « M(38-42) », 2026-12-30).
    expect(optionValueOf(article({ sizeLabel: "US M" }), "apparel")).toBe("M");
    expect(optionValueOf(article({ sizeLabel: "M(38-42)" }), "socks")).toBe("38-42");
    expect(optionValueOf(article({ sizeLabel: "L (43-46)" }), "socks")).toBe("43-46");
    expect(optionValueOf(article({ sizeLabel: "Unique" }), "apparel")).toBeNull();
    expect(optionValueOf(article({ sizeLabel: "Sprache: Französisch, Variation: Day" }), "cards")).toBeNull();
  });
});

describe("titleOf", () => {
  it("puts the brand once and drops marketplace noise", () => {
    expect(titleOf({ name: "RPT-2", brand: "Puma", colorway: null })).toBe("Puma RPT-2");
    expect(titleOf({ name: "New Balance 1906 Men's Sneakers Item details", brand: "New Balance", colorway: null })).toBe("New Balance 1906 Men's Sneakers");
    expect(titleOf({ name: "Pokémon UPC — Sprache: Französisch, Variation: Night", brand: "The Pokémon Company", colorway: null })).toBe("Pokémon UPC – Night (FR)");
  });
});

describe("buildDataListing", () => {
  it("makes one page per model with a variant per size, pictures with alt text, and a French description", () => {
    const { listing, left } = buildDataListing(
      [
        article({ gtinKey: "11", gtin: "11", sizeLabel: "40.5" }),
        article({ gtinKey: "12", gtin: "12", sizeLabel: "42", priceChf: null }),
      ],
      ["https://img.example/a.jpg", "https://img.example/b.jpg"]
    );
    expect(left).toEqual([]);
    expect(listing?.optionName).toBe("Taille");
    expect(listing?.variants.map((v) => [v.option, v.price, v.sku])).toEqual([
      ["40.5", 77.78, "404620-08-40.5"],
      // Same model without its own price: the sibling's.
      ["42", 77.78, "404620-08-42"],
    ]);
    expect(listing?.images[1]?.alt).toContain("photo 2 sur 2");
    expect(listing?.images[0]?.alt).toContain("(404620-08)");
    expect(listing?.descriptionHtml).toContain("Code style :</strong> 404620-08");
    expect(listing?.productType).toBe("Sneakers");
  });

  it("never makes a shoe page without the pointure, a price or a picture", () => {
    expect(buildDataListing([article({ sizeLabel: "Unique" })], ["https://img.example/a.jpg"]).left[0]?.why).toMatch(/pointure inconnue/);
    expect(buildDataListing([article({ priceChf: null })], ["https://img.example/a.jpg"]).left[0]?.why).toMatch(/aucun prix de vente/);
    expect(buildDataListing([article({})], []).listing).toBeNull();
  });
});

describe("creationDue", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  it("retries missing data a day later and failures with a growing delay, never a done one", () => {
    expect(creationDue(null, now)).toBe(true);
    expect(creationDue({ status: "DONE", attempts: 1, lastTriedAt: "2026-12-01 00:00:00" }, now)).toBe(false);
    expect(creationDue({ status: "NEEDS_DATA", attempts: 1, lastTriedAt: "2026-12-21 00:00:00" }, now)).toBe(false);
    expect(creationDue({ status: "NEEDS_DATA", attempts: 1, lastTriedAt: "2026-12-20 11:00:00" }, now)).toBe(true);
    expect(creationDue({ status: "FAILED", attempts: 2, lastTriedAt: "2026-12-21 01:00:00" }, now)).toBe(false);
    expect(creationDue({ status: "FAILED", attempts: 6, lastTriedAt: "2026-11-01 00:00:00" }, now)).toBe(false);
  });
});
