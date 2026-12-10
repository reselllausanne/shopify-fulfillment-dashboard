import { describe, expect, it } from "vitest";
import type { BuyableOffer, ShopListing } from "../buyElsewhere";
import { WHERE_TO_BUY_TTL_MS, isFresh, observationsFromSearch, readFreshSearch, recordSearch, selectFreshSearch, whereToBuyKey, type SearchRecord, type StoredRow } from "../buyElsewhereStore";
import type { PriceDb } from "@/lib/priceObservations/store";

const HOUR = 60 * 60_000;
const AT = new Date("2026-12-10T14:00:00Z");

const offer = (over: Partial<BuyableOffer> = {}): BuyableOffer => ({
  seller: "Ochsner Sport",
  title: "Nike Dunk Low Retro",
  url: "https://www.ochsnersport.ch/products/dunk-low",
  checkoutUrl: "https://www.ochsnersport.ch/cart/4242:1",
  direct: true,
  verdict: "GTIN_IN_STOCK",
  price: 119.9,
  currency: "CHF",
  sizeSeen: "EU 42",
  evidence: "variante Shopify au même code-barres, en stock",
  isSelf: false,
  ...over,
});
const listing = (over: Partial<ShopListing> = {}): ShopListing => ({ seller: "Galaxus", title: "Nike Dunk Low", priceChf: 129, url: "https://www.galaxus.ch/fr/s3/product/123", isSelf: false, ...over });

const record = (over: Partial<SearchRecord> = {}): SearchRecord => ({
  key: whereToBuyKey({ gtin: "4006381333931", name: "Nike Dunk Low (42)", size: "42" }),
  run: "run-1",
  at: AT,
  input: { gtin: "4006381333931", sku: "DD1391-100", name: "Nike Dunk Low (42)", size: "42" },
  result: {
    offers: [offer(), offer({ seller: "Zalando", url: "https://www.zalando.ch/p/1", checkoutUrl: "https://www.zalando.ch/p/1", direct: false, verdict: "UNVERIFIED", price: null, currency: null, sizeSeen: null, evidence: "code-barres vu sur la page, stock et taille non vérifiés" })],
    listings: [listing(), listing({ seller: "Resell Lausanne", priceChf: 135, url: null, isSelf: true })],
    dropped: 3,
    checked: 6,
    query: "Nike Dunk Low",
    size: "42",
    notes: ["Galaxus liste aussi nos propres offres : vérifier le vendeur sur la page."],
  },
  observedBy: "ou-acheter:admin",
  ...over,
});

/** The rows as the database gives them back (price as a Decimal-like object). */
const stored = (rec: SearchRecord): StoredRow[] =>
  observationsFromSearch(rec).map((r) => ({ ...r, price: r.price === null ? null : { toString: () => String(r.price) } }));

describe("the question asked", () => {
  it("is the barcode and the size when there is a barcode, whatever the channel calls the article", () => {
    const a = whereToBuyKey({ gtin: "036000291452", name: "Nike Dunk Low Panda (42)", size: "42" });
    expect(a).toBe("g:0036000291452|42");
    expect(whereToBuyKey({ gtin: "0036000291452", name: "NIKE DUNK LOW RETRO", size: " 42 " })).toBe(a);
    expect(whereToBuyKey({ gtin: "036000291452", name: "Nike Dunk Low", size: "43" })).not.toBe(a);
  });

  it("is the name and the size without a barcode", () => {
    expect(whereToBuyKey({ gtin: null, name: "  Nike  Dunk Low ", size: null })).toBe("n:nike dunk low|");
    expect(whereToBuyKey({ gtin: "123", name: "Nike Dunk Low", size: "42" })).toBe("n:nike dunk low|42");
  });
});

describe("freshness", () => {
  it("is one hour, the end included; a row from a clock slightly ahead still counts", () => {
    const now = AT.getTime();
    expect(isFresh(now - HOUR, now)).toBe(true);
    expect(isFresh(now - HOUR - 1, now)).toBe(false);
    expect(isFresh(now + 60_000, now)).toBe(true);
    expect(isFresh(now + 10 * 60_000, now)).toBe(false);
    expect(isFresh(Number.NaN, now)).toBe(false);
    expect(WHERE_TO_BUY_TTL_MS).toBe(HOUR);
  });
});

describe("keeping a search", () => {
  it("turns every offer and every listing into a price observation", () => {
    const rows = observationsFromSearch(record());
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      gtin: "4006381333931",
      sku: "DD1391-100",
      size: "42",
      sourceKind: "shop_page",
      sourceName: "Ochsner Sport",
      url: "https://www.ochsnersport.ch/products/dunk-low",
      price: 119.9,
      currency: "CHF",
      inStock: true,
      observedAt: AT,
      observedBy: "ou-acheter:admin",
      notes: "variante Shopify au même code-barres, en stock",
    });
    // A page with the barcode and no price is kept too: stock unknown, no currency invented.
    expect(rows[1]).toMatchObject({ sourceKind: "shop_page", sourceName: "Zalando", price: null, currency: null, inStock: null });
    // Google Shopping found the article by its name: its size is unknown.
    expect(rows[2]).toMatchObject({ sourceKind: "google_shopping", sourceName: "Galaxus", size: null, price: 129, currency: "CHF", inStock: null, notes: null });
    expect(rows[3]).toMatchObject({ sourceKind: "google_shopping", sourceName: "Resell Lausanne", url: null, details: expect.objectContaining({ isSelf: true }) });
    expect(new Set(rows.map((r) => (r.details as { run: string }).run))).toEqual(new Set(["run-1"]));
  });

  it("keeps nothing for an empty search, and names a shop by its host when the seller is unknown", () => {
    expect(observationsFromSearch(record({ result: { ...record().result, offers: [], listings: [] } }))).toEqual([]);
    const rows = observationsFromSearch(record({ result: { ...record().result, offers: [], listings: [listing({ seller: null, url: "https://www.footlocker.ch/fr/p/1" })] } }));
    expect(rows[0].sourceName).toBe("footlocker.ch");
  });
});

describe("answering again from what was kept", () => {
  it("gives back the same offers and listings, in the same order", () => {
    const rec = record();
    const got = selectFreshSearch(stored(rec), rec.key, AT.getTime() + 30 * 60_000);
    expect(got).toEqual({ ...rec.result, at: AT.toISOString() });
  });

  it("answers only the same question, only within the hour", () => {
    const rec = record();
    const rows = stored(rec);
    expect(selectFreshSearch(rows, whereToBuyKey({ gtin: "4006381333931", name: "x", size: "43" }), AT.getTime())).toBeNull();
    expect(selectFreshSearch(rows, rec.key, AT.getTime() + HOUR)).not.toBeNull();
    expect(selectFreshSearch(rows, rec.key, AT.getTime() + HOUR + 1)).toBeNull();
    expect(selectFreshSearch([], rec.key, AT.getTime())).toBeNull();
  });

  it("takes the latest search when the same question was asked twice, never a mix", () => {
    const first = record();
    const second = record({ run: "run-2", at: new Date(AT.getTime() + 10 * 60_000), result: { ...first.result, offers: [offer({ seller: "Snipes", price: 109 })], listings: [] } });
    const got = selectFreshSearch([...stored(first), ...stored(second)], first.key, AT.getTime() + 20 * 60_000);
    expect(got?.offers.map((o) => o.seller)).toEqual(["Snipes"]);
    expect(got?.listings).toEqual([]);
    expect(got?.at).toBe(second.at.toISOString());
  });

  it("ignores rows that are not from a search (a store capture, broken details)", () => {
    const rec = record();
    const rows: StoredRow[] = [
      { sourceKind: "store_manual", sourceName: "Ochsner", title: null, url: null, price: 99, currency: "CHF", notes: null, observedAt: AT, details: null },
      { sourceKind: "shop_page", sourceName: "X", title: null, url: "https://x.ch", price: 99, currency: "CHF", notes: null, observedAt: AT, details: { wtb: 1, search: rec.key } },
      { sourceKind: "shop_page", sourceName: "X", title: null, url: "https://x.ch", price: 99, currency: "CHF", notes: null, observedAt: AT, details: "nope" },
    ];
    expect(selectFreshSearch(rows, rec.key, AT.getTime())).toBeNull();
  });
});

describe("the database, best effort", () => {
  const fakeDb = (over: { findMany?: (args: unknown) => Promise<unknown>; createMany?: (args: { data: unknown[] }) => Promise<{ count: number }> }) =>
    ({ priceObservation: { findMany: over.findMany ?? (async () => []), createMany: over.createMany ?? (async ({ data }: { data: unknown[] }) => ({ count: data.length })) } }) as unknown as PriceDb;

  it("reads the stored answer with the barcode, the window and the question", async () => {
    const rec = record();
    let asked: unknown = null;
    const db = fakeDb({
      findMany: async (args) => {
        asked = args;
        return stored(rec);
      },
    });
    const got = await readFreshSearch(db, { key: rec.key, gtin: "4006381333931", now: new Date(AT.getTime() + 60_000) });
    expect(got?.offers).toHaveLength(2);
    expect(asked).toMatchObject({
      where: { gtin: "4006381333931", sourceKind: { in: ["google_shopping", "shop_page"] }, observedAt: { gte: new Date(AT.getTime() + 60_000 - HOUR) }, details: { path: ["search"], equals: rec.key } },
    });
  });

  it("answers null, without throwing, when the table is missing or the database hangs", async () => {
    const missing = fakeDb({ findMany: async () => Promise.reject(Object.assign(new Error("The table `public.PriceObservation` does not exist"), { code: "P2021" })) });
    expect(await readFreshSearch(missing, { key: "k", gtin: null })).toBeNull();
    const hanging = fakeDb({ findMany: () => new Promise(() => {}) });
    expect(await readFreshSearch(hanging, { key: "k", gtin: null, timeoutMs: 20 })).toBeNull();
  });

  it("writes every row of a search in one statement, and never throws", async () => {
    let written: unknown[] = [];
    const db = fakeDb({
      createMany: async ({ data }) => {
        written = data;
        return { count: data.length };
      },
    });
    expect(await recordSearch(db, record())).toBe(4);
    expect(written).toHaveLength(4);
    expect(written[0]).toMatchObject({ sourceKind: "shop_page", price: 119.9, details: expect.objectContaining({ wtb: 1, search: record().key, list: "offer", rank: 0 }) });
    const broken = fakeDb({ createMany: async () => Promise.reject(new Error("connection refused")) });
    const quiet = console.warn;
    console.warn = () => {};
    try {
      expect(await recordSearch(broken, record())).toBeNull();
    } finally {
      console.warn = quiet;
    }
    const hanging = fakeDb({ createMany: () => new Promise(() => {}) });
    expect(await recordSearch(hanging, record(), { timeoutMs: 20 })).toBeNull();
  });
});
