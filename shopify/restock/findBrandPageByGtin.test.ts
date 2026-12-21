import { describe, expect, it } from "vitest";
import { findBrandPageByGtin, gtinSearchVariants, productFromGtinSearch, sizeFromShopifyStorePages, type SearchFn } from "./findBrandPageByGtin";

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

    // Toupie / battling top: Cyrillic catalogue pages + Latin shop title for the same GTIN.
    const nado = productFromGtinSearch("6911400388060", [
      {
        link: "https://perm.markertoys.ru/catalog/x",
        title: "Игровой набор. Инфинити Надо. Волчок Мастер, Sickle Ghost",
        snippet: "Штрихкод: 6911400388060 ; Торговая марка: Infinity Nado",
      },
      {
        link: "https://www.toys-shop.gr/en/p/toys/1027006",
        title: "Auldey Toys Infinity Nado V - Master Series Sickle Ghost",
        snippet: "Auldey Toys Infinity Nado V - Master Series Sickle Ghost 634500 / 2. Barcode: 6911400388060",
        thumbnail: "https://img.example/nado.jpg",
      },
    ]);
    expect(nado).toMatchObject({ brand: "Infinity Nado", imageUrl: "https://img.example/nado.jpg" });
    expect(nado?.name).toMatch(/Infinity Nado.*Sickle Ghost/i);
    expect(nado?.name).not.toMatch(/Игровой/);
  });
});

describe("size next to the code", () => {
  it("takes the size written right before THIS code, not the neighbour's (Yeezy UK 8.5 vs UK 8)", () => {
    const hit = productFromGtinSearch("2116917472859", [
      {
        link: "https://basketo.pl/product-eng-43113-Adidas-Yeezy-Boost-350-V2-Onyx-HQ4540.html",
        title: "Adidas Yeezy Boost 350 V2 Onyx - HQ4540",
        snippet: "HQ4540. Producer code. UK 84065425944014. UK 8.52116917472859. Stan. New.",
      },
    ]);
    expect(hit).toMatchObject({ brand: "adidas", styleCode: "HQ4540", sizeLabel: "UK 8.5" });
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
  it("searches only the primary GTIN (no OR-pad noise) and keeps adidas women's style JI0188", async () => {
    const queries: string[] = [];
    const search: SearchFn = async (q) => {
      queries.push(q);
      if (q === '"197615660566"') {
        return [
          {
            link: "https://www.amazon.ca/Adidas-Originals-SL-72-Womens/dp/B0F7MSTFP9",
            title: "adidas Women's SL 72 Sneakers - Amazon.ca",
            snippet: "Brand, adidas. Style Number, JI0188. UPC, 197615660566.",
          },
        ];
      }
      return [{ link: "https://junk.example/x", title: "Halloween Blu-ray 796019815888", snippet: "noise" }];
    };
    const r = await findBrandPageByGtin("197615660566", search, { resolveOfficialPage: false });
    expect(queries).toEqual(['"197615660566"']);
    expect(r).toMatchObject({ ok: true, brand: "adidas", styleCode: "JI0188" });
  });
});

describe("size of the scanned barcode from search results (real 12-15 misses)", () => {
  it("Polish « rozmiar 37 » is a size (Allegro, New Balance 9060)", () => {
    const p = productFromGtinSearch("198689436286", [
      { link: "https://allegro.pl/produkt/x", title: "Buty New Balance 9060 G90602QL czarne - Sportowe", snippet: "New Balance buty sportowe skóra naturalna czarny rozmiar 37 za 500.94PLN, kod producenta: 198689436286" },
    ]);
    expect(p).toMatchObject({ sizeEu: "37", sizeLabel: "EU 37" });
  });

  it("a size table « 38.5, GTIN code ; 39, GTIN other » takes the size of this code only", () => {
    const p = productFromGtinSearch("4571633471902", [
      { link: "https://shop.example/p", title: "Asics Novablast 5", snippet: "Product details ; 38.5, GTIN 4571633471902 ; 39, GTIN 4571633471872 ; 40, GTIN 4571633471810" },
    ]);
    expect(p).toMatchObject({ sizeEu: "38.5" });
  });

  it("a bare US/UK number in a table is not taken for an EU size", () => {
    const p = productFromGtinSearch("4571633471902", [
      { link: "https://shop.example/p", title: "Asics Mens Novablast 5", snippet: "Product details ; 8.5, GTIN 4571633471902 ; 9, GTIN 4571633471872" },
    ]);
    expect(p?.sizeEu ?? null).toBeNull();
  });

  it("reads the variant carrying the barcode from a Shopify shop's product JSON (Taglia 37½ → EU 37.5)", async () => {
    const fetchJson = async (url: string) => {
      expect(url).toBe("https://newayciampino.it/products/unisex-1906-g19065ak-649660.js");
      return {
        options: [{ name: "Taglia", values: ["36", "37", "37½"] }],
        variants: [
          { barcode: "198687900635", option1: "36" },
          { barcode: "198687900918", option1: "37" },
          { barcode: "198687901144", option1: "37½" },
        ],
      };
    };
    const size = await sizeFromShopifyStorePages(
      "198687901144",
      [{ link: "https://newayciampino.it/products/unisex-1906-g19065ak-649660?srsltid=abc", title: "New Balance 1906" }],
      fetchJson,
    );
    expect(size).toMatchObject({ sizeEu: "37.5", sizeLabel: "EU 37.5" });
  });

  it("a shop page without this barcode gives nothing", async () => {
    const size = await sizeFromShopifyStorePages("198687901144", [{ link: "https://a.example/products/h", title: "x" }], async () => ({ options: ["Size"], variants: [{ barcode: "1", option1: "40" }] }));
    expect(size).toBeNull();
  });
});

