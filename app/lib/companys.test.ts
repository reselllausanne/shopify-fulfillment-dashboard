import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companysHealth, type CompanysRead } from "./companysCatalog";
import {
  CompanysPageGoneError,
  CompanysParseError,
  companysSlugFromUrl,
  fetchCompanysText,
  parseCompanysProduct,
  parseFlightRows,
  productSlugsInPage,
  type CompanysProduct,
} from "./companysClient";
import { companysColorName, companysPrice, selectCompanysOffers } from "./companysOffers";
import { isValidEan13, offeredPieces, storeScrapedOffers } from "./scrapedShop";

/** The data rows of a real page (28.12.2026), cut down to the ones the reader needs. */
const PAGE = fs.readFileSync(path.join(__dirname, "__fixtures__", "companys-product.txt"), "utf8");
const SLUG = "ihkate-blazer--20125220-900004442";
const product = (): CompanysProduct => parseCompanysProduct(PAGE, SLUG);

describe("reading a product page", () => {
  it("reads every detail, with the exact stock of each size", () => {
    const p = product();
    expect(p).toMatchObject({
      title: "IHKATE Blazer", brand: "Ichi", gender: "FEMALE", styleNo: "20125220", colorNo: "900004442",
      shopGroup: { key: "Jackets", label: "Jacken" }, modelGroup: "Blazer", colorName: "BLUE + RED STRIPES",
      composition: "74% Polyester, 22% Viskose, 4% Elasthan", fit: "Regular fit", sleeve: "Lange Ärmel",
      priceChf: 39.95, normalPriceChf: 79.9, siblingSlugs: ["ihkate-blazer--20125220-900004434"],
    });
    expect(p.description).toContain("Ein-Knopf-Verschluss");
    expect(p.care).toHaveLength(5);
    expect(p.sizes.map((s) => [s.size, s.stock])).toEqual([["XS", 0], ["S", 3], ["M", 0], ["L", 0], ["XL", 0], ["XXL", 0]]);
    expect(p.sizes[1]).toMatchObject({ gtin: "5715753246708", listedInStock: true, listedPriceChf: 39.95 });
    expect(p.images).toHaveLength(8);
    expect(p.images[0]).toMatch(/^https:\/\/images\.dkcompanyshop\.com\/3915_[0-9a-f-]+\?w=1200$/);
  });
  it("reads the same product from the full HTML page", () => {
    const half = Math.floor(PAGE.length / 2);
    const html = [PAGE.slice(0, half), PAGE.slice(half)].map((part) => `<script>self.__next_f.push([1,${JSON.stringify(part)}])</script>`).join("");
    expect(parseCompanysProduct(html, SLUG)).toEqual(product());
  });
  it("adds up the online warehouses that hold the same size", () => {
    const twice = PAGE.replace('"$122","$123"', '"$122","$122","$123"');
    expect(parseCompanysProduct(twice, SLUG).sizes[1]!.stock).toBe(6);
  });
  it("keeps the length of trousers with the waist", () => {
    const jeans = PAGE.replace('"location":"PCA","size":"XS"', '"length":"32","location":"PCA","size":"25"');
    expect(parseCompanysProduct(jeans, SLUG).sizes[0]!.size).toBe("25/32");
  });
  it("refuses a page that is not the product asked for", () => {
    expect(() => parseCompanysProduct(PAGE, "other-blazer--1-2")).toThrow(CompanysParseError);
    expect(() => parseCompanysProduct("", SLUG)).toThrow(CompanysParseError);
  });
  it("sees that an article is gone although the shop answers 200", () => {
    expect(() => parseCompanysProduct('2:E{"digest":"NEXT_NOT_FOUND"}\n', SLUG)).toThrow(CompanysPageGoneError);
  });
  it("reads an article asked for under its old name", () => {
    expect(parseCompanysProduct(PAGE, "old-name--20125220-900004442")).toMatchObject({ title: "IHKATE Blazer", siblingSlugs: ["ihkate-blazer--20125220-900004434"] });
  });
  it("walks over long texts by their length in bytes", () => {
    const text = 'Ärmel\n2:"not a row"';
    const rows = parseFlightRows(`1:T${Buffer.byteLength(text).toString(16)},${text}3:{"a":1}\n:HL["x"]\n4:I["mod"]\n5:["$","p",null,{}]`);
    expect([...rows.keys()].filter((k) => rows.get(k) !== undefined && k)).toEqual(["1", "3", "5"]);
    expect(rows.get("1")).toBe(text);
  });
  it("recognises product links only", () => {
    expect(companysSlugFromUrl("https://www.companys.com/de-ch/a-b--10-20?x=1")).toBe("a-b--10-20");
    expect(companysSlugFromUrl("https://www.companys.com/de-ch/damen/kleider")).toBeNull();
    expect(productSlugsInPage('"/de-ch/a--1-2" "/de-ch/a--1-2" "/de-ch/damen/shop"')).toEqual(["a--1-2"]);
    expect([isValidEan13("5715753246708"), isValidEan13("5715753246709"), isValidEan13("")]).toEqual([true, false, false]);
  });
});

describe("asking the shop", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const url = `https://www.companys.com/de-ch/${SLUG}`;
  const answer = (status: number, body = "", to = url) =>
    Object.defineProperties(new Response(body, { status }), { url: { value: to }, redirected: { value: to !== url } });

  it("tries again after an error of the shop", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(answer(500)).mockRejectedValueOnce(new Error("cut")).mockResolvedValueOnce(answer(200, "ok"));
    vi.stubGlobal("fetch", fetchMock);
    const read = fetchCompanysText(url);
    await vi.runAllTimersAsync();
    expect(await read).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("does not insist on a page that is gone or sent elsewhere", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer(404)));
    await expect(fetchCompanysText(url)).rejects.toThrow(CompanysPageGoneError);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answer(200, "home", "https://www.companys.com/de-ch/damen")));
    await expect(fetchCompanysText(url)).rejects.toThrow(CompanysPageGoneError);
  });
});

const read = (over: Partial<CompanysRead> = {}): CompanysRead => ({
  startedAt: "", finishedAt: "", discovery: { slugs: 1, inSitemap: 1, onlyInCategories: 0, categoryErrors: 0 },
  products: [product()], gone: [], failed: [], resumed: 0, partial: false, ...over,
});

describe("is this the whole shop?", () => {
  it("yes when everything was read and agrees", () => {
    expect(companysHealth(read(), 1)).toMatchObject({ complete: true, reasons: [], sizes: 6, sizesInStock: 1, pieces: 3, disagree: 0 });
  });
  it("no after a limited read, unread pages, a sudden drop or an empty shop", () => {
    expect(companysHealth(read({ partial: true }), null).complete).toBe(false);
    expect(companysHealth(read({ failed: [{ slug: "a--1-2", error: "HTTP 500" }] }), null).complete).toBe(false);
    expect(companysHealth(read(), 2).complete).toBe(false);
    expect(companysHealth(read({ products: [] }), null).complete).toBe(false);
  });
  it("no when the page contradicts itself", () => {
    const p = product();
    p.priceChf = 19.95;
    expect(companysHealth(read({ products: [p] }), null)).toMatchObject({ complete: false, disagree: 6 });
  });
});

describe("what we sell", () => {
  it("prices: delivery under 69 CHF, 30 % and at least 15 CHF", () => {
    expect(companysPrice(39.95)).toMatchObject({ shippingChf: 5.5, landedChf: 45.45, sellChf: 60.45 });
    expect(companysPrice(69)).toMatchObject({ shippingChf: 5.5 });
    expect(companysPrice(100)).toMatchObject({ shippingChf: 0, landedChf: 100, sellChf: 130 });
    expect(companysPrice(0)).toBeNull();
  });
  it("offers half of the stock and never the last piece", () => {
    expect([0, 1, 2, 3, 4, 17, 60].map(offeredPieces)).toEqual([0, 0, 1, 1, 2, 8, 12]);
  });
  it("makes one offer of the blazer, size S", () => {
    const { offers, refused, notOffered } = selectCompanysOffers([product()]);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      supplierVariantId: "cpy_5715753246708", providerKey: "CPY_5715753246708", supplierSku: "20125220-900004442",
      price: 60.45, stock: 1, sizeRaw: "S", supplierProductName: "IHKATE Blazer – Blue + Red Stripes",
      supplierProductType: "kind:suit", supplierGender: "women", supplierColorway: "Blue + Red Stripes / White",
    });
    const note = JSON.parse(offers[0]!.manualNote);
    expect(note).toMatchObject({ type: "companys_landed_cost", buyChf: 39.95, landedChf: 45.45, shopStock: 3, shopShelf: "Jacken > Blazer" });
    expect(note.descriptionText).toContain("Material: 74% Polyester, 22% Viskose, 4% Elasthan. ");
    expect(note.descriptionText).not.toMatch(/\.[.,]/);
    expect(refused.sold_out).toBe(5);
    expect(notOffered).toHaveLength(5);
  });
  it("says no to a last piece, a missing price, a contradiction and a barcode on two articles", () => {
    const why = (change: (p: CompanysProduct) => void) => {
      const p = product();
      change(p);
      return selectCompanysOffers([p]).refused;
    };
    expect(why((p) => (p.sizes[1]!.stock = 1)).last_piece).toBe(1);
    expect(why((p) => { p.priceChf = 0; p.sizes[1]!.listedPriceChf = 0; }).no_price).toBe(1);
    expect(why((p) => (p.sizes[1]!.listedInStock = false)).sources_disagree).toBe(1);
    expect(why((p) => (p.images = [])).no_photo).toBe(1);
    expect(selectCompanysOffers([product(), { ...product(), slug: "x--1-2" }]).refused.barcode_twice).toBe(2);
  });
  it("offers an article sold above the brand's normal price", () => {
    const { offers } = selectCompanysOffers([{ ...product(), normalPriceChf: 39.95 }]);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ price: 60.45 });
  });
  it("writes colours the way people do", () => {
    expect(companysColorName("PURE CASHMERE L'EAU")).toBe("Pure Cashmere L'eau");
    expect(companysColorName(null)).toBeNull();
  });
});

describe("writing", () => {
  const { offers, notOffered } = selectCompanysOffers([product()]);
  it("takes off sale whatever a complete read did not offer, and only what it read otherwise", async () => {
    const run = vi.fn(async (sql: string) => (sql.includes('"added"') ? [{ added: true }] : [{}, {}]));
    expect(await storeScrapedOffers(run, "cpy", { offers, notOffered, complete: true })).toEqual({ onSale: 1, added: 1, kept: 0, takenOffSale: 2 });
    expect(run.mock.calls.at(-1)).toEqual([expect.stringContaining('"stock" = 0'), ['["cpy_5715753246708"]', true]]);
    await storeScrapedOffers(run, "cpy", { offers, notOffered, complete: false });
    expect(run.mock.calls.at(-1)).toEqual([expect.any(String), [JSON.stringify(notOffered), false]]);
  });
});
