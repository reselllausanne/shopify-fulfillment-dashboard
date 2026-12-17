import { describe, expect, it } from "vitest";
import { categoryFits, classifyStockxCategory, productTypeFix } from "./stockxCategory";
import { categorySyncDue, planCategoryChange } from "./categorySync";

const cls = (categories: unknown, title = "", extra: Record<string, string> = {}) =>
  classifyStockxCategory({ categories, title, ...extra });

describe("classifyStockxCategory", () => {
  it("never answers without a StockX path (no Sneakers default)", () => {
    expect(cls(undefined, "Nike Dunk Low Panda")).toBeNull();
    expect(cls([], "Pop Mart Labubu")).toBeNull();
  });

  it("puts collectibles in toys, not sneakers", () => {
    const c = cls(["collectibles", "figures"], "Pop Mart Labubu Big Into Energy")!;
    expect(c.target).toBe("tg-5-8-1");
    expect(categoryFits("gid://shopify/TaxonomyCategory/aa-8-8", c)).toBe(false);
    expect(cls(["collectibles", "blind-boxes", "opened-boxes"])!.target).toBe("tg-5-8-1");
    expect(cls(["collectibles", "plushes"])!.target).toBe("tg-5-8-11");
    expect(cls(["collectibles", "toys"], "LEGO Icons Optimus Prime", { brand: "LEGO" })!.target).toBe("tg-5-7-12");
    expect(cls(["collectibles", "toys"], "Roblox Mini Figure 2 Pack")!.target).toBe("tg-5");
  });

  it("keeps the store's existing shoe categories", () => {
    const c = cls(["sneakers", "performance"], "Nike LeBron 21")!;
    expect(categoryFits("gid://shopify/TaxonomyCategory/sg-1-3-5", c)).toBe(true); // Basketball Shoes
    expect(categoryFits("gid://shopify/TaxonomyCategory/aa-8-8", c)).toBe(true);
    expect(categoryFits("gid://shopify/TaxonomyCategory/tg-5-7-12", c)).toBe(false);
  });

  it("splits StockX cleats by sport", () => {
    expect(cls(["shoes", "cleats"], "Jordan 1 Retro Low Golf Travis Scott")!.target).toBe("sg-4-7-15");
    const golf = cls(["shoes", "cleats"], "Jordan 1 Retro Low Golf Travis Scott")!;
    expect(categoryFits("gid://shopify/TaxonomyCategory/sg-1-18-8", golf)).toBe(false); // out of Soccer Shoes
    expect(cls(["shoes", "cleats"], "Jordan 1 Mid TD Cleat Game Royal")!.target).toBe("sg-1-1-7");
    expect(cls(["shoes", "cleats"], "Jordan 1 Retro MCS Low Chicago")!.target).toBe("sg-1-2");
    const soccer = cls(["shoes", "cleats"], "Nike Phantom GX 2 Elite FG")!;
    expect(soccer.target).toBe("sg-1-18-8");
    expect(categoryFits("gid://shopify/TaxonomyCategory/sg-1-18-8", soccer)).toBe(true);
  });

  it("refines generic parents to the StockX leaf", () => {
    const sun = cls(["accessories", "eyewear", "sunglasses"])!;
    expect(categoryFits("gid://shopify/TaxonomyCategory/aa-2", sun)).toBe(false);
    expect(sun.target).toBe("aa-2-27");
    expect(cls(["apparel", "bottoms", "jeans"])!.target).toBe("aa-1-12-4");
    expect(cls(["shoes", "boots"], "UGG Classic Ultra Mini")!.target).toBe("aa-8-3");
  });

  it("splits hoodies from crewnecks by title", () => {
    expect(cls(["apparel", "tops", "hoodies-and-sweatshirts"], "Essentials Hoodie Black")!.target).toBe("aa-1-1-7-2");
    expect(cls(["apparel", "tops", "hoodies-and-sweatshirts"], "Aime Leon Dore Crewneck Sweatshirt")!.target).toBe("aa-1-1-7-4");
  });

  it("accepts the 'trading cards' spelling", () => {
    expect(cls(["trading cards", "sealed-boxes"], "Pokémon Prismatic Evolutions")!.target).toBe("ae-2-2-3");
    expect(cls(["trading-cards", "sealed-boxes"], "2024 Topps Chrome Baseball Hobby Box")!.target).toBe("ae-2-2-3-4");
  });
});

describe("productTypeFix", () => {
  const fig = cls(["collectibles", "figures"])!;
  const shoe = cls(["shoes", "slippers"])!;
  it("only fixes types that contradict the department", () => {
    expect(productTypeFix("Sneakers", fig, "collectibles")).toBe("Collectibles");
    expect(productTypeFix("Collectibles", fig, "collectibles")).toBeNull();
    expect(productTypeFix("Basketball Shoes", cls(["apparel", "tops", "t-shirts"])!, "streetwear")).toBe("Streetwear");
    expect(productTypeFix("Streetwear", shoe, "sneakers")).toBe("Sneakers");
    expect(productTypeFix("Basketball Shoes", cls(["sneakers", "performance"])!, "sneakers")).toBeNull();
    expect(productTypeFix("T-Shirt", cls(["apparel", "tops", "t-shirts"])!, "streetwear")).toBeNull();
  });
});

describe("planCategoryChange", () => {
  it("writes nothing when category and type already fit", () => {
    expect(
      planCategoryChange("gid://shopify/Product/1", { productType: "Sneakers", categoryId: "gid://shopify/TaxonomyCategory/aa-8-8" }, { cat: ["sneakers", "lifestyle"], pt: "sneakers", t: "Nike Dunk", b: "Nike", g: "men" })
    ).toBeNull();
  });
  it("plans category and type together", () => {
    expect(
      planCategoryChange("gid://shopify/Product/2", { productType: "Sneakers", categoryId: "gid://shopify/TaxonomyCategory/aa-8-8" }, { cat: ["collectibles", "figures"], pt: "collectibles", t: "Bearbrick 400%", b: "Bearbrick", g: "unisex" })
    ).toEqual({ productId: "gid://shopify/Product/2", from: "aa-8-8", fromType: "Sneakers", category: "tg-5-8-1", productType: "Collectibles", rule: "collectibles/figures" });
  });
});

describe("categorySyncDue", () => {
  it("runs once a day after the hour (Zurich)", () => {
    const at = (iso: string) => new Date(iso);
    expect(categorySyncDue(at("2026-12-17T00:30:00Z"), {}, 2)).toBe(false); // 01:30 Zurich
    expect(categorySyncDue(at("2026-12-17T01:30:00Z"), {}, 2)).toBe(true); // 02:30 Zurich
    expect(categorySyncDue(at("2026-12-17T05:00:00Z"), { lastOkDay: "2026-12-17" }, 2)).toBe(false);
    expect(categorySyncDue(at("2026-12-17T05:00:00Z"), { lastTryAt: "2026-12-17T04:00:00Z", error: "x" }, 2)).toBe(false);
  });
});
