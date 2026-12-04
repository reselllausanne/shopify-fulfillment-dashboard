import { describe, expect, it } from "vitest";
import { findBrandPageByGtin, gtinSearchVariants, productFromGtinSearch, type SearchFn } from "./findBrandPageByGtin";

const nikeUrl = "https://www.nike.com/ch/t/court-borough-low-2-schuh-fur-babys-und-kleinkinder-NsKtlb/BQ5453-001";

const fake: SearchFn = async (q) => {
  if (q.startsWith("site:nike.com")) return [{ link: nikeUrl, title: "Nike Court Borough Low 2" }];
  if (q.includes('"193145977099"')) {
    return [
      { link: "https://www.de.fnac.ch/QUIKSILV/a1", title: "Quiksilver Rucksack" },
      { link: "https://www.amazon.ca/Nike-Court-Borough-Toddler-Bq5453-001/dp/B07YVPV9ZP", title: "Nike Court Borough Low 2 (TDV) Toddler Bq5453-001" },
      { link: "https://en-qa.sssports.com/nike-kids/193145977099.html", title: "Nike Kids' Court Borough Low 2", snippet: "BQ5453-001" },
    ];
  }
  return [];
};

describe("productFromGtinSearch", () => {
  it("names a sock pack from a page that contains the barcode, with the size written next to it", () => {
    const hit = productFromGtinSearch("198729005700", [
      { link: "https://www.google.com/search?q=198729005700", title: "198729005700" },
      {
        link: "https://catalog.example/q",
        title: "Everyday Eleva - Socks - Socks - 38-425 - Q1823z 198729005700",
        snippet: "Nike Everyday Elevated Socks 3 Pairs Black IH8522 902. UPC. 198729005700.",
      },
      {
        link: "https://adrenaline.pl/product-pol-60631-Skarpety-Nike-Everyday-Elevated-IH8522-902.html",
        title: "Skarpety Nike Everyday Elevated IH8522-902 | Adrenaline.pl",
        snippet: "34-38 198729034236 38-42 198729005700 42-46 198729027221",
      },
    ]);
    expect(hit).toMatchObject({ brand: "Nike", styleCode: "IH8522-902", sizeLabel: "38-42" });
    expect(hit?.name).toMatch(/Everyday Elevated/);
  });

  it("identifies non-shoe products from any brand (beanie, laces, game) with size and thumbnail", () => {
    const beanie = productFromGtinSearch("0623555527589", [
      {
        link: "https://www.galaxus.ch/en/s8/product/arcteryx-bird-head-toque",
        title: "Arc'teryx Bird Head Toque Beanie One Size - Galaxus",
        snippet: "EAN 0623555527589, MPN: X000006756, Eden/Black",
        thumbnail: "https://img.example/toque.jpg",
        isShopping: true,
      },
    ]);
    expect(beanie).toMatchObject({ brand: "Arc'teryx", styleCode: "X000006756", sizeLabel: "Unique", imageUrl: "https://img.example/toque.jpg" });
    expect(beanie?.name).toMatch(/Bird Head Toque/);

    const laces = productFromGtinSearch("5056243301234", [
      {
        link: "https://shop.example/laces",
        title: "Crep Protect Flat Laces White 120cm | Shop",
        snippet: "Barcode 5056243301234",
      },
    ]);
    expect(laces).toMatchObject({ brand: "Crep Protect", sizeLabel: "120cm" });
  });
});

describe("findBrandPageByGtin", () => {
  it("variants: 12 digits first", () => {
    expect(gtinSearchVariants("00193145977099")[0]).toBe("193145977099");
  });
  it("finds the official Nike page from a GTIN", async () => {
    const r = await findBrandPageByGtin("00193145977099", fake);
    expect(r).toMatchObject({ ok: true, brand: "nike", styleCode: "BQ5453-001", url: "https://www.nike.com/ch/t/x/BQ5453-001" });
  });
  it("fails cleanly when nothing names a brand", async () => {
    const r = await findBrandPageByGtin("00193145977099", async () => []);
    expect(r).toMatchObject({ ok: false, error: "brand_not_found" });
  });
});
