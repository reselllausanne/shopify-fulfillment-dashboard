import { describe, expect, it } from "vitest";
import { resolveGalaxusProductCategoryPath } from "@/galaxus/exports/productClassification";
import { GALAXUS_CATEGORY_PATHS } from "@/galaxus/exports/galaxusCategoryPaths";

/**
 * Galaxus assigns a product type only on Producttypes.xlsx leaves.
 * "Mode > Alles in Mode > Bekleidung" is a branch — never ship it.
 */
describe("apparel category leaves", () => {
  it("never resolves to the bare Bekleidung branch", () => {
    for (const path of Object.values(GALAXUS_CATEGORY_PATHS)) {
      expect(path).not.toBe("Mode > Alles in Mode > Bekleidung");
    }
  });

  it.each([
    ["Supreme Standard Tee Fluorescent Yellow", "Shirts"],
    ["Nike Sportswear Club Jersey", "Shirts"],
    ["Fear of God Essentials Hoodie Black", "Pullover"],
    ["Nike Tech Fleece Crewneck Grey", "Pullover"],
    ["Stone Island Down Puffer Jacket", "Winterjacken"],
    ["Arc'teryx Beta Rain Jacket", "Regenjacken"],
    ["Supreme Coach Jacket Black", "Leichte Jacken"],
    ["Patagonia Nano Puff Vest", "Westen"],
    ["Ralph Lauren Oxford Shirt Blue", "Hemden"],
  ])("%s → %s", (title, expectedLeaf) => {
    const path = resolveGalaxusProductCategoryPath({ title });
    expect(path).toContain(expectedLeaf);
    expect(path.split(" > ").length).toBeGreaterThanOrEqual(4);
  });

  it("StockX hoodie alias resolves to Pullover, not Shirts", () => {
    const path = resolveGalaxusProductCategoryPath({
      title: "Fear of God Essentials Fleece Hoodie (FW24) Black",
      productType: "hoodies",
    });
    expect(path).toContain("Pullover");
  });

  it("StockX sneaker alias + running model resolves to Laufschuhe", () => {
    for (const title of ["ASICS Gel-Nimbus 26 Blue", "On Running Cloudflow 5 Slam Jam", "Hoka One One Speedgoat 7 Vintage Yellow"]) {
      expect(resolveGalaxusProductCategoryPath({ title, productType: "sneakers" })).toContain("Laufschuhe");
    }
    expect(resolveGalaxusProductCategoryPath({ title: "adidas Campus 00s Core Black", productType: "sneakers" })).toContain("Sneakers");
  });

  it("StockX generic aliases refine by title (AssortmentErrors Step 3)", () => {
    const cases: Array<[string, string, string]> = [
      ["adidas Adilette 22 Slides Magic Lime", "sneakers", "Sandalen"],
      ["Nike Vista Sandal Light British Tan", "sneakers", "Sandalen"],
      ["Crocs Classic Clog Disney Princesses (Kids)", "sneakers", "Hausschuhe"],
      ["adidas Women's Terrex Techrock Gore-Tex Pro Jacket Black", "apparel", "Leichte Jacken"],
      ["Nike Devin Booker Repel 8\" Basketball Shorts", "apparel", "Shorts"],
      ["adidas Jamaica Bob Marley Track Pants Black", "apparel", "Hosen"],
      ["adidas Argentina 2026 Tiro Jersey White", "apparel", "Shirts"],
    ];
    for (const [title, productType, leaf] of cases) {
      expect(resolveGalaxusProductCategoryPath({ title, productType })).toContain(leaf);
    }
  });

  it("accessories, figures and football boots leave the coarse StockX alias buckets", () => {
    const cases: Array<[string, string, string]> = [
      ["Supreme Franklin CFX Pro Batting Glove Black", "accessories", "Handschuhe"],
      ["Nike Country Belt Black/Silver", "accessories", "Gürtel"],
      ["Supreme Box Logo Beanie Black", "beanies", "Mütze"],
      ["Bearbrick Superalloy Keith Haring 200% Multi", "collectibles", "Sammelfigur"],
      ["Youtooz Funneh Vinyl Figure", "collectibles", "Sammelfigur"],
      ["adidas Predator League Fold-Over Tongue Firm Ground", "sneakers", "Fussballschuhe"],
      ["adidas Campus 00s Core Black", "sneakers", "Sneakers"],
    ];
    for (const [title, productType, leaf] of cases) {
      expect(resolveGalaxusProductCategoryPath({ title, productType })).toContain(leaf);
    }
  });

  /**
   * StockX leaf aliases (breadcrumb level 2/3). Prod sample 2026-12-10: every boot, sandal and loafer
   * under "shoes" shipped as Sneakers, every accessory under "accessories" as Cap.
   */
  const leaf = (title: string, breadcrumbAliases: string[]) =>
    resolveGalaxusProductCategoryPath({ title, breadcrumbAliases, supplierKey: "stx" }).split(" > ").pop();

  it.each([
    ['Timberland 6" Premium Waterproof Boot Wheat', ["shoes", "boots"], "Boots + Stiefel"],
    ["Blundstone 585 Rustic Brown", ["shoes", "boots"], "Boots + Stiefel"],
    ["Dr. Martens 2976 Chelsea Black Smooth", ["shoes", "boots"], "Boots + Stiefel"],
    ["Birkenstock Arizona Birko-Flor Black", ["shoes", "slides-and-sandals"], "Sandalen"],
    ["YZY YS-01 Black", ["shoes", "slides-and-sandals"], "Sandalen"],
    ["Nike Benassi Jdi Black", ["shoes", "slides-and-sandals"], "Sandalen"],
    ["Gucci Double G Thong Sandal Leather", ["shoes", "slides-and-sandals"], "Flip-Flops"],
    ["Birkenstock Boston Clog Suede Taupe", ["shoes", "slides-and-sandals"], "Hausschuhe"],
    ["Dr. Martens 1461 Smooth Leather Oxford Black", ["shoes", "oxfords"], "Halbschuhe"],
    ["Vans Skate Loafer Black Suede", ["shoes", "loafers"], "Halbschuhe"],
  ])("footwear leaf alias: %s %j → %s", (title, aliases, expected) => {
    expect(leaf(title, aliases)).toBe(expected);
  });

  it.each([
    // No dedicated leaf mapped for heels / flats: unchanged.
    ["Christian Louboutin So Kate 120mm Pump Black Patent Leather", ["shoes", "heels"], "Sneakers"],
    ["adidas Campus 00s Core Black", ["sneakers", "lifestyle"], "Sneakers"],
    ["Nike SB Dunk Low Avenger Navy", ["sneakers", "performance"], "Sneakers"],
    ["Crocs Classic Clog Black", ["shoes", "clogs"], "Hausschuhe"],
  ])("footwear regression: %s %j → %s", (title, aliases, expected) => {
    expect(leaf(title, aliases)).toBe(expected);
  });

  it.each([
    ["Puma Ultra Pro FG/AG Ultra Blue White Pro Green", "Fussballschuhe"],
    ["Mizuno Morelia II Club FG Black Galaxy Silver", "Fussballschuhe"],
    ["adidas World Cup Cleats Black White", "Fussballschuhe"],
    ["Nike Hypervenom 3 EA Sports Fifa 18", "Fussballschuhe"],
    // Other sports filed under "cleats" stay where they were.
    ["Jordan 1 Retro Golf Triple Black", "Golfschuhe"],
    ["Converse One Star Ox Golf le Fleur Color Block Pack Green", "Sneakers"],
    ["adidas RS15 Elite SG Rugby Lucid Red", "Sneakers"],
    ["Brooks Wire 8 Blue Glow Nightlife Red", "Sneakers"],
  ])("cleats leaf: %s → %s", (title, expected) => {
    expect(leaf(title, ["shoes", "cleats"])).toBe(expected);
  });

  it("stud codes are only read under the cleats leaf", () => {
    expect(leaf("Nike Air Force 1 Low AG White", ["sneakers", "lifestyle"])).toBe("Sneakers");
    expect(leaf("Puma Suede FG Black", ["sneakers", "lifestyle"])).toBe("Sneakers");
  });

  it.each([
    ["Brooks Ghost 16 Black Ebony", ["sneakers", "performance"], "Laufschuhe"],
    ["Brooks Adrenaline GTS 24 Alloy White", ["sneakers", "performance"], "Laufschuhe"],
    ["Norda 001A Cinder", ["sneakers", "performance"], "Laufschuhe"],
    ["On Running Cloudultra 2 Aloe Terracotta", ["sneakers", "performance"], "Laufschuhe"],
    ["ASICS GT-2000 13 Lite-Show Black", ["sneakers", "performance"], "Laufschuhe"],
    // Basketball / skate / tennis under "performance" are not running shoes.
    ["Nike Kobe 9 Elite Influence", ["sneakers", "performance"], "Sneakers"],
    ["Li-Ning Way of Wade 10 Team No Sleep", ["sneakers", "performance"], "Sneakers"],
    ["Nike Court Air Zoom Vapor 12 HC Travis Scott", ["sneakers", "performance"], "Sneakers"],
    // The extra running lines are not read under "lifestyle".
    ["Brooks Ghost 16 Black Ebony", ["sneakers", "lifestyle"], "Sneakers"],
  ])("performance running: %s %j → %s", (title, aliases, expected) => {
    expect(leaf(title, aliases)).toBe(expected);
  });

  it.each([
    ["Oakley Holbrook Sunglasses Matte Black Tortoise", ["accessories", "eyewear", "sunglasses"], "Sonnenbrille"],
    ["Casio G-Shock GW-9400-1", ["accessories", "watches"], "Armbanduhr"],
    ["Jacquemus Le Bob Gadjo Bow Knotted Bucket Hat Off White", ["accessories", "headwear", "bucket-hats"], "Hut"],
    ["Arc'teryx Bird Head Toque Black", ["accessories", "headwear", "beanies"], "Mütze"],
    ["Supreme The North Face S Logo Nuptse Mitts Black", ["accessories", "other-accessories", "gloves"], "Handschuhe"],
    ["Supreme Camp Cap Black", ["accessories", "headwear", "caps"], "Cap"],
    // Unmapped accessory leaves keep the previous fallback.
    ["Rimowa Leather Card Holder Black", ["accessories", "wallets-and-card-holders", "card-holders"], "Cap"],
  ])("accessory leaf alias: %s %j → %s", (title, aliases, expected) => {
    expect(leaf(title, aliases)).toBe(expected);
  });

  it.each([
    ["Polo Ralph Lauren Short Sleeve Crewneck Classic Fit T-shirt Black", ["apparel", "tops", "t-shirts"], "Shirts"],
    ["Stone Island Short Sleeve T-Shirt Navy Blue", ["apparel", "tops", "t-shirts"], "Shirts"],
    ["Aime Leon Dore Unisphere Short-Sleeve Tee Cream", ["apparel", "tops", "t-shirts"], "Shirts"],
    ["Burberry Edward Short Sleeve Check Shirt Archive Beige", ["apparel", "tops", "shirts"], "Shirts"],
    ["Chrome Hearts Boxer Brief Shorts Black/White", ["apparel", "undergarments"], "Unterhosen"],
    ["Arc'teryx x BEAMS Atom Hoodie Tranquil", ["apparel", "outerwear", "jackets-and-coats"], "Leichte Jacken"],
    ["Canada Goose Crofton Down Puffer Black", ["apparel", "outerwear", "jackets-and-coats"], "Winterjacken"],
    ["Canada Goose Freestyle Crew Vest Navy", ["apparel", "outerwear", "jackets-and-coats"], "Westen"],
    ["Maison Kitsune Fox Head Cardigan Beige", ["apparel", "tops", "sweaters-and-knits"], "Pullover"],
    ["Stussy x Nike UV Crew Black", ["apparel", "tops", "hoodies-and-sweatshirts"], "Pullover"],
    // Regressions: real shorts and sweatshirts keep their leaf.
    ["Eric Emanuel EE Basic Short Black", ["apparel", "bottoms", "shorts"], "Shorts"],
    ["Nike Sportswear Club Fleece Sweat Short Grey", ["apparel", "tops"], "Shorts"],
    ["Fear of God Essentials Crewneck Sweatshirt Black", ["apparel", "tops", "t-shirts"], "Pullover"],
    ["Supreme Small Box Tee White", ["apparel", "tops", "t-shirts"], "Shirts"],
  ])("apparel leaf alias: %s %j → %s", (title, aliases, expected) => {
    expect(leaf(title, aliases)).toBe(expected);
  });

  it("short sleeve is not Shorts on the title-only path either", () => {
    expect(resolveGalaxusProductCategoryPath({ title: "Stone Island Short Sleeve T-Shirt Navy Blue" })).toContain("Shirts");
    expect(resolveGalaxusProductCategoryPath({ title: "Nike Dri-FIT Challenger Short Black" })).toContain("Shorts");
    expect(resolveGalaxusProductCategoryPath({ title: "Nike Sportswear Tech Fleece Shorts Black" })).toContain("Shorts");
  });
});
