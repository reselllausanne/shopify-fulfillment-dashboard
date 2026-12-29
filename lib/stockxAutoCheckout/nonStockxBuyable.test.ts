import { describe, expect, it } from "vitest";
import {
  classifySlugMissingOutcome,
  isClearlyNotStockxBuyable,
  isStockxPlausibleWithoutSlug,
} from "@/lib/stockxAutoCheckout/nonStockxBuyable";

describe("classifySlugMissingOutcome", () => {
  it("#7568 Audemars × Travis Watch Face Tee → skipped (not on StockX)", () => {
    const title = "Travis Scott CJ x Audemars Piguet Watch Face Tee Green";
    expect(classifySlugMissingOutcome({ title })).toBe("skipped");
    expect(isClearlyNotStockxBuyable({ title }).label).toMatch(/watch_face|audemars|fixed_price/);
  });

  it("#7598 Nike Everyday Plus Cushioned Crew Socks → skipped", () => {
    const title = "Nike Everyday Plus Cushioned Crew Socks";
    expect(classifySlugMissingOutcome({ title })).toBe("skipped");
    expect(isClearlyNotStockxBuyable({ title }).notBuyable).toBe(true);
  });

  it("#7630 Topps NBA Hoops Hobby Box → needs_human (StockX-plausible)", () => {
    const title = "2026 Topps NBA Hoops Basketball Hobby Box";
    expect(isStockxPlausibleWithoutSlug({ title })).toBe(true);
    expect(classifySlugMissingOutcome({ title })).toBe("needs_human");
  });

  it("sneakers without slug stay needs_human", () => {
    expect(classifySlugMissingOutcome({ title: "Nike Air Force 1 Low Panda" })).toBe("needs_human");
    expect(classifySlugMissingOutcome({ title: "Adidas Handball Spezial Fox Brown" })).toBe(
      "needs_human"
    );
  });

  it("Essentials: only the stocked SKUs stay off StockX", () => {
    expect(classifySlugMissingOutcome({ title: "Fear of God Essentials Fleece Hoodie Black", sku: "192HO246250F-XXL" })).toBe("skipped");
    expect(isClearlyNotStockxBuyable({ title: "Fear of God Essentials Fleece Hoodie Black", sku: "192HO246250F-XXL" }).label).toBe("excluded:essentials");
    // #8188: colours we do not hold are bought.
    expect(isClearlyNotStockxBuyable({ title: "Fear of God Essentials Fleece Hoodie Desert Sand", sku: "192HO246257F-XL" }).notBuyable).toBe(false);
    expect(isClearlyNotStockxBuyable({ title: "Fear of God Essentials Sweatpants Jet Black", sku: "130SP242024F-XL" }).notBuyable).toBe(false);
    expect(
      isClearlyNotStockxBuyable({ title: "Fear of God Essentials Chest Logo Hoodie Jet Black/Jet Black", sku: "192250500126861 / 192SP242054F-XL" }).notBuyable
    ).toBe(false);
    expect(classifySlugMissingOutcome({ title: "Crocs Classic Clog Black" })).toBe("needs_human");
  });

  it("buys BAPE on StockX except the owned fixed-price BAPE stock", () => {
    const sku = "1L30-191-309/1L30-291-308/001FWL301309-BLK-41";
    expect(isClearlyNotStockxBuyable({ title: "A Bathing Ape Bape Sta OS #2 Black Camo", sku }).notBuyable).toBe(false);
    expect(isClearlyNotStockxBuyable({ title: "BAPE Shark Full Zip Hoodie" }).notBuyable).toBe(false);
    expect(isClearlyNotStockxBuyable({ title: "BAPE Big Ape Head Tee White" }).label).toBe("in_stock_fixed_price");
    expect(isClearlyNotStockxBuyable({ title: "BAPE Sakura Tree Tee Black - M" }).label).toBe("in_stock_fixed_price");
    expect(isClearlyNotStockxBuyable({ title: "Some Tee", productId: "15356478325122" }).notBuyable).toBe(true);
  });

  it("blocks only Flash / Lightning McQueen clogs, not other Crocs or Alexander McQueen", () => {
    expect(isClearlyNotStockxBuyable({ title: "Crocs Lightning McQueen (42, 43)" }).label).toBe(
      "flash_mcqueen_crocs"
    );
    expect(
      isClearlyNotStockxBuyable({ title: "Crocs Classic Clog", gtin: "191448430952" }).notBuyable
    ).toBe(true);
    expect(
      isClearlyNotStockxBuyable({ title: "Crocs Classic Clog South Park The Boys (38)" }).notBuyable
    ).toBe(false);
    expect(
      isClearlyNotStockxBuyable({ title: "Crocs Mattel Pink Barbie Cls Clg (40)" }).notBuyable
    ).toBe(false);
    expect(
      isClearlyNotStockxBuyable({ title: "Alexander McQueen Sprint Runner White Black" }).notBuyable
    ).toBe(false);
  });

  it("unknown apparel without strong denylist stays needs_human", () => {
    expect(classifySlugMissingOutcome({ title: "Some Random Collab Graphic Tee Black" })).toBe(
      "needs_human"
    );
  });
});

describe("manual GOAT hold", () => {
  it("#7707 Jordan 1 Swarovski stays blocked even when a StockX slug exists", () => {
    const hit = isClearlyNotStockxBuyable({
      title: "Air Jordan 1 Retro High OG Swarovski",
      sku: "HF6248-002-43",
    });
    expect(hit.notBuyable).toBe(true);
    expect(hit.label).toBe("goat_jordan_swarovski");
  });

  it("plain Jordan 1 is not held", () => {
    expect(
      isClearlyNotStockxBuyable({ title: "Air Jordan 1 Retro High OG Chicago", sku: "DZ5485-612" })
        .notBuyable
    ).toBe(false);
  });
});

describe("Alo Yoga (user 2026-12-21: bags and 1/4 zips from the supplier, the rest on StockX)", () => {
  it("keeps bags and 1/4 zips off StockX", () => {
    for (const title of [
      "Alo Yoga Iconic Shopper Tote Bag Grey Tiedye",
      "Alo Accolade 1/4 Zip Pullover Black",
      "Alo Yoga Accolade Quarter-Zip Pullover Navy (M)",
      "Alo Yoga Explorer Backpack Black",
    ]) {
      expect(isClearlyNotStockxBuyable({ title }), title).toEqual({ notBuyable: true, label: "alo_bag_or_quarter_zip" });
    }
  });
  it("lets every other Alo item go to StockX", () => {
    for (const title of ["Alo Yoga Accolade Hoodie Black (M)", "Alo Yoga Airlift High-Waist Legging Black (S)", "Alo Yoga Accolade Crew Neck Pullover"]) {
      expect(isClearlyNotStockxBuyable({ title }).notBuyable, title).toBe(false);
    }
  });
});
