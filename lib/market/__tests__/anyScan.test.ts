import { describe, expect, it } from "vitest";
import {
  adviseResale,
  cleanShops,
  netFromSell,
  pairSalesPer30,
  parseBought,
  verdictAtTag,
  volumeTier,
  type Signals,
} from "../anyScanRules";
import type { MarketPrices } from "../resalePrices";

const quiet: Signals = {
  amazonBought: null,
  amazonReviews: null,
  shopsCh: 0,
  ourSales180: 0,
  pairSales30: null,
};

describe("Amazon « bought last month »", () => {
  it("reads the number in English and German", () => {
    expect(parseBought("1K+ bought in past month")).toBe(1000);
    expect(parseBought("100+ Mal im letzten Monat gekauft")).toBe(100);
    expect(parseBought("2.000+ Mal im letzten Monat gekauft")).toBe(2000);
    expect(parseBought("")).toBeNull();
    expect(parseBought(null)).toBeNull();
  });
});

describe("Swiss shops", () => {
  it("keeps each shop's cheapest, drops far-off prices, cheapest first", () => {
    const shops = cleanShops([
      { seller: "Galaxus", priceChf: 129, url: null, title: null },
      { seller: "galaxus", priceChf: 125, url: null, title: null },
      { seller: "MediaMarkt", priceChf: 119, url: null, title: null },
      { seller: "Manor", priceChf: 139, url: null, title: null },
      { seller: "Junk", priceChf: 9, url: null, title: null },
    ]);
    expect(shops.map((s) => [s.seller, s.priceChf])).toEqual([
      ["MediaMarkt", 119],
      ["galaxus", 125],
      ["Manor", 139],
    ]);
  });
});

describe("sales volume", () => {
  it("is strong with Amazon buyers, our own sales or a busy size", () => {
    expect(volumeTier({ ...quiet, amazonBought: 200 }).tier).toBe("FORT");
    expect(volumeTier({ ...quiet, ourSales180: 3 }).tier).toBe("FORT");
    expect(volumeTier({ ...quiet, pairSales30: 40 }).tier).toBe("FORT");
  });
  it("is medium, weak, or unknown otherwise, and says why", () => {
    expect(volumeTier({ ...quiet, shopsCh: 9 }).tier).toBe("MOYEN");
    expect(volumeTier({ ...quiet, shopsCh: 2 }).tier).toBe("FAIBLE");
    const none = volumeTier(quiet);
    expect(none.tier).toBe("INCONNU");
    expect(none.why).toEqual(["Aucun signal de vente trouvé"]);
    expect(volumeTier({ ...quiet, amazonBought: 50, shopsCh: 3 }).why).toEqual([
      "Amazon : 50+ achetés le mois dernier",
      "3 boutiques en Suisse",
    ]);
  });
  it("counts a pair's StockX + GOAT sales per month", () => {
    const pair = {
      lines: [
        { source: "stockx", kind: "sales", summary: { count: 20, days: 10 } },
        { source: "goat", kind: "sales", summary: { count: 6, days: 60 } },
        {
          source: "google",
          kind: "offers",
          summary: { count: 30, days: null },
        },
      ],
    } as unknown as MarketPrices;
    expect(pairSalesPer30(pair)).toBe(63);
    expect(pairSalesPer30(null)).toBeNull();
  });
});

describe("resale advice and verdict", () => {
  it("lists 1 % under the cheapest Swiss shop; a Galaxus sale leaves sell ex VAT − saldo VAT − shipping", () => {
    expect(netFromSell(108.1, 7)).toBe(90.7);
    const a = adviseResale({
      shops: [
        { seller: "MediaMarkt", priceChf: 109.19, url: null, title: null },
      ],
      amazonChf: 90,
      pairEstimateChf: null,
      signals: { ...quiet, amazonBought: 300, shopsCh: 1 },
      shipChf: 7,
    });
    expect(a.sellInclChf).toBe(108.1);
    expect(a.basis).toMatch(/MediaMarkt/);
    expect(a.netChf).toBe(90.7);
    expect(a.volume).toBe("FORT");
    expect(a.minProfitChf).toBe(10);
    expect(a.maxTagChf).toBe(80);
    expect(verdictAtTag(a, 70)).toMatchObject({
      code: "ACHETER",
      profitChf: 20.7,
    });
    expect(verdictAtTag(a, 85).code).toBe("POTENTIEL");
    expect(verdictAtTag(a, 100).code).toBe("NON");
    expect(verdictAtTag(a, null).code).toBe("PRIX");
  });
  it("prices against Galaxus when it sells it, ignores marketplaces, and shows the cheapest as a risk", () => {
    const shops = [
      { seller: "eBay - seller_de", priceChf: 120, url: null, title: null },
      { seller: "Manor", priceChf: 150, url: null, title: null },
      { seller: "galaxus.ch", priceChf: 180, url: null, title: null },
    ];
    const a = adviseResale({
      shops,
      amazonChf: 110,
      pairEstimateChf: null,
      signals: quiet,
      shipChf: 7,
    });
    expect(a.basis).toMatch(/Galaxus/);
    expect(a.sellInclChf).toBe(178.2);
    expect(a.cheapest).toEqual({ seller: "Amazon.de", priceChf: 110 });
    const noGalaxus = adviseResale({
      shops: shops.slice(0, 2),
      amazonChf: null,
      pairEstimateChf: null,
      signals: quiet,
      shipChf: 7,
    });
    expect(noGalaxus.basis).toMatch(/Manor/);
    expect(noGalaxus.cheapest).toEqual({
      seller: "eBay - seller_de",
      priceChf: 120,
    });
  });
  it("never says « buy » when it sells far cheaper elsewhere", () => {
    const a = adviseResale({ shops: [{ seller: "galaxus.ch", priceChf: 210, url: null, title: null }], amazonChf: 70, pairEstimateChf: null, signals: { ...quiet, amazonBought: 1000, shopsCh: 1 }, shipChf: 7 });
    expect(a.volume).toBe("FORT");
    expect(verdictAtTag(a, 120).code).toBe("POTENTIEL");
  });
  it("uses the pair's sales, then Amazon, when no Swiss shop sells it", () => {
    expect(
      adviseResale({
        shops: [],
        amazonChf: 80,
        pairEstimateChf: 150,
        signals: quiet,
        shipChf: 7,
      }).basis,
    ).toMatch(/StockX/);
    expect(
      adviseResale({
        shops: [],
        amazonChf: 80,
        pairEstimateChf: null,
        signals: quiet,
        shipChf: 7,
      }).basis,
    ).toMatch(/Amazon/);
    const none = adviseResale({
      shops: [],
      amazonChf: null,
      pairEstimateChf: null,
      signals: quiet,
      shipChf: 7,
    });
    expect(none.sellInclChf).toBeNull();
    expect(verdictAtTag(none, 50).code).toBe("NON");
  });
  it("asks more of a slow seller", () => {
    const shops = [{ seller: "Coop", priceChf: 200, url: null, title: null }];
    const weak = adviseResale({
      shops,
      amazonChf: null,
      pairEstimateChf: null,
      signals: { ...quiet, shopsCh: 1 },
      shipChf: 7,
    });
    expect(weak.volume).toBe("FAIBLE");
    expect(weak.minProfitChf).toBeGreaterThan(40);
    expect(
      verdictAtTag(weak, Math.floor(weak.netChf! - weak.minProfitChf!)).code,
    ).toBe("POTENTIEL");
  });
});
