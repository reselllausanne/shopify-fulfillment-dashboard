import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseTallyProduct, readTallyCatalog, selectTallyOffers, tallyBarcode, tallyComposition, tallyHealth, tallyPrice,
  type RawTallyProduct, type TallyRead,
} from "./tally";

/** A real article (28.12.2026), cut down to the fields the reader asks for. Its normal price is raised to make it an offer. */
const child = (size: string, value: number, gtin: string, qty: number) => ({
  sku: `SDRPESTELLA-BLK001-${size}`, name: `JERSEY BODYCON DRESS HH ${size} ${gtin}`, size: value, status: 1,
  final_price: 25.95, regular_price: 49.95, stock: { qty, is_in_stock: qty > 0 },
});
const raw = (over: Partial<RawTallyProduct> = {}): RawTallyProduct => ({
  id: 1, sku: "SDRPESTELLA-BLK001", name: "Schwarzes Strickkleid mit Pailletten", description: "<p>Bringt&nbsp;Glanz.</p>",
  url_path: "jersey-bodycon-dress-hh-7612958160311.html", hierfamily: "SDSWPU", main_color_select: "Black", tsk: 1_798_477_945,
  category: [{ name: "Kleidung" }, { name: "Strick" }, { name: "BLACK FRIDAY" }, { name: "Kleider & Röcke" }],
  media_gallery: [
    { typ: "image", image: "/S/D/b.jpg", pos: 2 }, { typ: "video", image: "/S/D/v.mp4", pos: 0 }, { typ: "image", image: "/S/D/a.jpg", pos: 1 },
  ],
  configurable_options: [{ values: [{ value_index: "16", label: "S" }, { value_index: "18", label: "M" }, { value_index: "20", label: "L" }] }],
  material_type1: "60%VI", material_type2: "40%PES", material_type3: "0%", status: 1, final_price: 25.95, regular_price: 49.95,
  stock: { qty: 0, is_in_stock: true },
  configurable_children: [child("L", 20, "7612958160311", 0), child("M", 18, "7612958160328", 7), child("S", 16, "7612958160335", 1)],
  ...over,
});
const second = (r = raw()) => new Map((r.configurable_children ?? []).filter((c) => c.stock!.qty).map((c) => [c.sku, c]));
const product = (over: Partial<RawTallyProduct> = {}) => parseTallyProduct(raw(over), second(raw(over)));

describe("reading an article", () => {
  it("keeps every detail and the exact stock of each size", () => {
    expect(product()).toMatchObject({
      title: "Schwarzes Strickkleid mit Pailletten", description: "Bringt Glanz.", shelves: ["Kleider & Röcke", "Strick"],
      color: "Black", composition: "60% Viskose, 40% Polyester", priceChf: 25.95, normalPriceChf: 49.95, notForSale: false,
      url: "https://www.tally-weijl.com/de_CH/jersey-bodycon-dress-hh-7612958160311.html",
      images: ["https://www.tally-weijl.com/img/1200/1800/resize/S/D/a.jpg", "https://www.tally-weijl.com/img/1200/1800/resize/S/D/b.jpg"],
    });
    expect(product().sizes.map((s) => [s.size, s.gtin, s.stock])).toEqual([
      ["L", "7612958160311", 0], ["M", "7612958160328", 7], ["S", "7612958160335", 1],
    ]);
  });
  it("takes a barcode only from the end of the internal name, and only a valid one", () => {
    expect(tallyBarcode("2 CIRCLES BELT, Black, 34/6 36/8 7612959772766")).toBe("7612959772766");
    expect(tallyBarcode("2 CIRCLES BELT 7612959772767")).toBeNull();
    expect(tallyBarcode("7612959772766 BELT")).toBeNull();
    expect(tallyBarcode("WOVEN DENIM SHORT BLK006 36")).toBeNull();
    expect(tallyBarcode(undefined)).toBeNull();
  });
  it("leaves the fabric empty rather than incomplete", () => {
    expect(tallyComposition(["98.5%CO", "1.5%EA", "0%"])).toBe("98.5% Baumwolle, 1.5% Elasthan");
    expect(tallyComposition(["90%PU", "10%ME"])).toBeNull();
    expect(tallyComposition(["60%CO"])).toBeNull();
    expect(tallyComposition(["0%", null])).toBeNull();
  });
});

const read = (over: Partial<TallyRead> = {}): TallyRead => ({
  finishedAt: "", refreshedAt: "2026-12-28T17:12:25Z", products: [product()], secondList: 2, ...over,
});
const NOW = Date.parse("2026-12-28T22:00:00Z");

describe("is this the whole shop?", () => {
  it("yes when both lists agree and are fresh", () => {
    expect(tallyHealth(read(), 1, NOW)).toMatchObject({ complete: true, reasons: [], sizes: 3, sizesInStock: 2, pieces: 8, disagree: 0 });
  });
  it("no when it is empty, frozen, suddenly smaller, without barcodes or contradictory", () => {
    const complete = (r: TallyRead, last: number | null = null, now = NOW) => tallyHealth(r, last, now).complete;
    expect(complete(read({ products: [] }))).toBe(false);
    expect(complete(read(), null, NOW + 40 * 3_600_000)).toBe(false);
    expect(complete(read({ refreshedAt: null }))).toBe(false);
    expect(complete(read(), 2)).toBe(false);
    expect(complete(read({ products: [{ ...product(), sizes: product().sizes.map((s) => ({ ...s, gtin: null, second: s.second && { ...s.second, gtin: null } })) }] }))).toBe(false);
    expect(complete(read({ products: [parseTallyProduct(raw(), new Map())] }))).toBe(false);
  });
});

describe("what we sell", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("prices: 30 % and at least 10 CHF, delivery free because purchases are grouped", () => {
    expect(tallyPrice(25.95)).toMatchObject({ landedChf: 25.95, sellChf: 35.95 });
    expect(tallyPrice(60)).toMatchObject({ sellChf: 78 });
    expect(tallyPrice(0)).toBeNull();
  });
  it("offers half of the stock, never the last piece", () => {
    const { offers, refused, notOffered } = selectTallyOffers([product()]);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      supplierVariantId: "tly_7612958160328", providerKey: "TLY_7612958160328", supplierSku: "SDRPESTELLA-BLK001", price: 35.95,
      stock: 3, sizeRaw: "M", supplierBrand: "Tally Weijl", supplierProductType: "kind:dress", supplierGender: "women",
    });
    expect(JSON.parse(offers[0]!.manualNote)).toMatchObject({ type: "tally_landed_cost", buyChf: 25.95, landedChf: 25.95, shopStock: 7, shopShelf: "Kleider & Röcke > Strick", descriptionText: "Bringt Glanz. Material: 60% Viskose, 40% Polyester.",
    });
    expect(refused).toEqual({ sold_out: 1, last_piece: 1 });
    expect(notOffered).toEqual(["tly_7612958160311", "tly_7612958160335"]);
  });
  it("says no above the normal price, unless allowed", () => {
    const full = { regular_price: 25.95 };
    expect(selectTallyOffers([product(full)]).refused.above_normal_price).toBe(1);
    vi.stubEnv("SCRAPER_TLY_MAX_OVER_NORMAL", "1.6");
    expect(selectTallyOffers([product(full)]).offers).toHaveLength(1);
  });
  it("says no to a gift card, an article not sold online, one without photo and a barcode on two articles", () => {
    const why = (over: Partial<RawTallyProduct>) => selectTallyOffers([product(over)]).refused;
    expect(why({ sku: "ECOMGIFTCARD-0001" }).not_for_sale).toBe(2);
    expect(why({ special_free_text: "SHOP IN STORES" }).not_for_sale).toBe(2);
    expect(why({ media_gallery: [] }).no_photo).toBe(1);
    expect(selectTallyOffers([product(), product({ sku: "OTHER-1" })]).refused.barcode_twice).toBe(2);
  });
});

describe("reading the shop", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (rows: Array<{ sku: string }>, total = rows.length, index = "v1") =>
    new Response(JSON.stringify({ hits: { total: { value: total }, hits: rows.map((r) => ({ _index: index, _source: r })) } }));
  it("joins the two lists", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => answer(/simple/.test(decodeURIComponent(url)) ? [...second().values()] : [raw()])));
    const got = await readTallyCatalog();
    expect(got.secondList).toBe(2);
    expect(tallyHealth(got, null, Date.parse(got.refreshedAt!)).complete).toBe(true);
  });
  it("refuses a list with articles missing, or cut across two versions", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([raw()], 3)));
    await expect(readTallyCatalog()).rejects.toThrow("3 announced");
    let page = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (page++ ? answer([raw({ sku: "B-1" })], 501, "v2") : answer([raw()], 501))));
    await expect(readTallyCatalog()).rejects.toThrow("rebuilt");
  });
});
