import { describe, expect, it } from "vitest";
import {
  decimalToNumber,
  isValidGtin,
  latestPerSource,
  normalizeCurrency,
  normalizeGtin,
  normalizePrice,
  normalizeSize,
  normalizeSourceKind,
  normalizeText,
  normalizeUrl,
  parseObservationInput,
  toView,
} from "../normalize";

describe("barcodes", () => {
  it("gives one form per article whatever the scanner or the shop wrote", () => {
    expect(normalizeGtin("4006381333931")).toBe("4006381333931");
    // UPC-12, EAN-13 and GTIN-14 of the same article
    expect(normalizeGtin("036000291452")).toBe("0036000291452");
    expect(normalizeGtin("0036000291452")).toBe("0036000291452");
    expect(normalizeGtin("00036000291452")).toBe("0036000291452");
    // EAN-8 in its 13-digit form; a packaging GTIN-14 stays itself
    expect(normalizeGtin("96385074")).toBe("0000096385074");
    expect(normalizeGtin("10012345678902")).toBe("10012345678902");
    // grouped by a person, or with the scanner's line end
    expect(normalizeGtin(" 4006 3813 33931\r\n")).toBe("4006381333931");
    expect(normalizeGtin("400-638-133-3931")).toBe("4006381333931");
  });

  it("refuses what is not a barcode", () => {
    expect(normalizeGtin("DD1391-100")).toBeNull();
    expect(normalizeGtin("12345")).toBeNull();
    expect(normalizeGtin("12345678901")).toBeNull(); // 11 digits
    expect(normalizeGtin("0000000000000")).toBeNull();
    expect(normalizeGtin("")).toBeNull();
    expect(normalizeGtin(null)).toBeNull();
  });

  it("checks the check digit, in any form", () => {
    expect(isValidGtin("4006381333931")).toBe(true);
    expect(isValidGtin("4006381333932")).toBe(false);
    expect(isValidGtin(normalizeGtin("036000291452"))).toBe(true);
    expect(isValidGtin(normalizeGtin("96385074"))).toBe(true);
    expect(isValidGtin("10012345678902")).toBe(true);
    expect(isValidGtin("abc")).toBe(false);
    expect(isValidGtin(null)).toBe(false);
  });
});

describe("prices", () => {
  it("reads a price as people and shops write it", () => {
    expect(normalizePrice("129.90")).toBe(129.9);
    expect(normalizePrice("129,90")).toBe(129.9);
    expect(normalizePrice("CHF 129.–")).toBe(129);
    expect(normalizePrice("129.-")).toBe(129);
    expect(normalizePrice("Fr. 89.50")).toBe(89.5);
    expect(normalizePrice("89.50 CHF")).toBe(89.5);
    expect(normalizePrice("€ 99,95")).toBe(99.95);
    expect(normalizePrice("1'299.90")).toBe(1299.9);
    expect(normalizePrice("1’299,90")).toBe(1299.9);
    expect(normalizePrice("1 299,90")).toBe(1299.9);
    expect(normalizePrice("1.299,90")).toBe(1299.9);
    expect(normalizePrice("1,299.90")).toBe(1299.9);
    expect(normalizePrice("1.299")).toBe(1299);
    expect(normalizePrice("12.5")).toBe(12.5);
    expect(normalizePrice("129.")).toBe(129);
    expect(normalizePrice(" 140 ")).toBe(140);
    expect(normalizePrice(129.999)).toBe(130);
    expect(normalizePrice(74.95)).toBe(74.95);
  });

  it("refuses an unreadable, empty, negative or absurd price", () => {
    expect(normalizePrice("")).toBeNull();
    expect(normalizePrice("gratuit")).toBeNull();
    expect(normalizePrice("0")).toBeNull();
    expect(normalizePrice("-5")).toBeNull();
    expect(normalizePrice("1.29.90")).toBeNull();
    expect(normalizePrice("12.3456")).toBeNull();
    expect(normalizePrice("250000")).toBeNull();
    expect(normalizePrice(Number.NaN)).toBeNull();
    expect(normalizePrice(null)).toBeNull();
    expect(normalizePrice({})).toBeNull();
  });

  it("names the currency by its ISO code", () => {
    expect(normalizeCurrency("chf")).toBe("CHF");
    expect(normalizeCurrency("Fr.")).toBe("CHF");
    expect(normalizeCurrency("€")).toBe("EUR");
    expect(normalizeCurrency(" eur ")).toBe("EUR");
    expect(normalizeCurrency("SEK")).toBe("SEK");
    expect(normalizeCurrency("francs")).toBeNull();
    expect(normalizeCurrency(null)).toBeNull();
  });

  it("reads a database decimal back as a number", () => {
    expect(decimalToNumber({ toString: () => "129.90" })).toBe(129.9);
    expect(decimalToNumber("74.5")).toBe(74.5);
    expect(decimalToNumber(12)).toBe(12);
    expect(decimalToNumber(null)).toBeNull();
    expect(decimalToNumber("abc")).toBeNull();
  });
});

describe("text, sizes, links, kinds", () => {
  it("cleans what a person typed", () => {
    expect(normalizeText("  Ochsner   Sport\tLausanne \n", 120)).toBe("Ochsner Sport Lausanne");
    expect(normalizeText("   ", 120)).toBeNull();
    expect(normalizeText("abcdef", 3)).toBe("abc");
    expect(normalizeSize("42,5")).toBe("42.5");
    expect(normalizeSize(" EU 40 2/3 ")).toBe("EU 40 2/3");
    expect(normalizeSize("")).toBeNull();
  });

  it("keeps only web links", () => {
    expect(normalizeUrl("https://www.ochsnersport.ch/fr/p/123")).toBe("https://www.ochsnersport.ch/fr/p/123");
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("ochsnersport.ch")).toBeNull();
    expect(normalizeUrl("")).toBeNull();
  });

  it("knows the four sources", () => {
    expect(normalizeSourceKind("store_manual")).toBe("store_manual");
    expect(normalizeSourceKind(" Google_Shopping ")).toBe("google_shopping");
    expect(normalizeSourceKind("stockx")).toBeNull();
  });
});

describe("a store capture", () => {
  const now = new Date("2026-12-10T15:00:00Z");

  it("becomes a store price in CHF, the barcode in its one form", () => {
    const r = parseObservationInput({ gtin: "036000291452", price: "129,90", sourceName: " Foot Locker  Flon ", size: "42,5", inStock: true, observedBy: "Théo", notes: "promo" }, { now });
    expect(r).toEqual({
      ok: true,
      value: {
        gtin: "0036000291452",
        sku: null,
        size: "42.5",
        title: null,
        sourceKind: "store_manual",
        sourceName: "Foot Locker Flon",
        url: null,
        price: 129.9,
        currency: "CHF",
        inStock: true,
        observedAt: now,
        observedBy: "Théo",
        notes: "promo",
        details: null,
      },
    });
  });

  it("says what is missing or wrong", () => {
    const err = (body: Record<string, unknown>) => {
      const r = parseObservationInput(body, { now });
      return r.ok ? null : r.error;
    };
    expect(err({ price: "100", sourceName: "X" })).toBe("Code-barres ou référence manquant.");
    expect(err({ gtin: "12345", price: "100", sourceName: "X" })).toMatch(/illisible/);
    expect(err({ gtin: "4006381333932", price: "100", sourceName: "X" })).toMatch(/faux/);
    expect(err({ gtin: "4006381333931", sourceName: "X" })).toBe("Prix manquant ou illisible.");
    expect(err({ gtin: "4006381333931", price: "100" })).toBe("Nom du magasin manquant.");
    expect(err({ gtin: "4006381333931", price: "100", sourceName: "X", currency: "francs" })).toBe("Devise inconnue.");
    expect(err({ gtin: "4006381333931", price: "100", sourceName: "X", sourceKind: "stockx" })).toBe("Type de source inconnu.");
    expect(err({ gtin: "4006381333931", price: "100", sourceName: "X", observedAt: "2027-01-01" })).toMatch(/futur/);
    expect(err({ gtin: "4006381333931", price: "100", sourceName: "X", url: "ftp://x" })).toMatch(/Lien/);
  });

  it("takes a supplier line with its reference, currency and date", () => {
    const r = parseObservationInput({ sourceKind: "supplier_csv", sku: "DD1391-100", price: 95, currency: "eur", sourceName: "NER", observedAt: "2026-12-09T08:00:00Z" }, { now });
    expect(r.ok && r.value).toMatchObject({ sourceKind: "supplier_csv", gtin: null, sku: "DD1391-100", price: 95, currency: "EUR", observedAt: new Date("2026-12-09T08:00:00Z") });
  });
});

describe("price history", () => {
  const row = (sourceKind: string, sourceName: string, price: number | null, at: string) => ({ sourceKind, sourceName, price, observedAt: at });

  it("keeps the latest priced sighting of each source, cheapest first", () => {
    const rows = [
      row("shop_page", "Ochsner", 139, "2026-12-01T10:00:00Z"),
      row("shop_page", "ochsner ", 119, "2026-12-08T10:00:00Z"), // same shop, newer: replaces 139
      row("shop_page", "Zalando", null, "2026-12-09T10:00:00Z"), // no price: not a price sighting
      row("shop_page", "Zalando", 125, "2026-12-02T10:00:00Z"),
      row("store_manual", "Ochsner", 99, "2026-12-05T10:00:00Z"), // a store is another source than the site
      row("google_shopping", "Galaxus", 149, "2026-12-09T10:00:00Z"),
    ];
    expect(latestPerSource(rows).map((r) => `${r.sourceKind}:${r.sourceName.trim()}:${r.price}`)).toEqual(["store_manual:Ochsner:99", "shop_page:ochsner:119", "shop_page:Zalando:125", "google_shopping:Galaxus:149"]);
    expect(latestPerSource(rows, 2)).toHaveLength(2);
    expect(latestPerSource([])).toEqual([]);
  });

  it("keeps the cheaper price when one search saw the same source twice, whatever the order", () => {
    const at = "2026-12-09T10:00:00Z";
    const twice = [row("google_shopping", "Zalando", 129, at), row("google_shopping", "Zalando", 99, at)];
    expect(latestPerSource(twice).map((r) => r.price)).toEqual([99]);
    expect(latestPerSource([...twice].reverse()).map((r) => r.price)).toEqual([99]);
    // A newer sighting still wins over an older cheaper one.
    expect(latestPerSource([row("shop_page", "Snipes", 89, "2026-12-01T10:00:00Z"), row("shop_page", "Snipes", 109, at)]).map((r) => r.price)).toEqual([109]);
  });

  it("shows a stored row to the screens", () => {
    const v = toView({
      id: "a",
      gtin: "4006381333931",
      sku: null,
      size: "42",
      title: null,
      sourceKind: "shop_page",
      sourceName: "Resell Lausanne",
      url: null,
      price: { toString: () => "129.90" },
      currency: "CHF",
      inStock: true,
      observedAt: new Date("2026-12-10T10:00:00Z"),
      observedBy: "ou-acheter:admin",
      notes: null,
      details: { isSelf: true },
    });
    expect(v).toMatchObject({ price: 129.9, observedAt: "2026-12-10T10:00:00.000Z", isSelf: true, sourceKind: "shop_page" });
  });
});
