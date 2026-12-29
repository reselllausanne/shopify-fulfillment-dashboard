import { describe, expect, it } from "vitest";
import {
  addClockSample,
  DEFAULT_IDS_PER_HOUR,
  estimateListedAt,
  idsPerHour,
  conditionCodeOf,
  estimate,
  expandQueries,
  guessCategory,
  hasWord,
  isQuiet,
  parseQuietHours,
  quietLength,
  searchLines,
  isWorthIt,
  normSize,
  parseInput,
  parseSearchItem,
  pollIntervalSec,
  queryFromTitle,
  refPricesFromStockx,
  refusal,
  vintedCheckoutUrl,
  vintedMarketRef,
  type VintedListing,
  ringBody,
  ringTitle,
  ringsPhone,
} from "./core";

const RAW = {
  id: 11277926169,
  title: "Nike Dunk Low Panda (GS) noir et blanc - taille 39",
  item_box: { first_line: "Nike", second_line: "39 · Bon état" },
  price: { amount: "15.00", currency_code: "EUR" },
  total_item_price: { amount: "16.45", currency_code: "EUR" },
  url: "/items/11277926169-nike-dunk-low-panda-gs-noir-et-blanc-taille-39",
  user: { business: false, login: "jurgenvb" },
  photo: { url: "https://images1.vinted.net/t/x/f800/y.webp" },
  promoted: false,
};

const RULES = { query: "nike dunk low panda", matchMode: "ALL" as const, excludeWords: [], sizes: [], conditions: [], minPrice: null, maxPrice: null };

function listing(over: Partial<VintedListing> = {}): VintedListing {
  return { ...parseSearchItem(RAW)!, ...over };
}

describe("parseSearchItem", () => {
  it("reads brand, size, condition and both prices from a search row", () => {
    expect(parseSearchItem(RAW)).toMatchObject({
      itemId: "11277926169",
      brand: "Nike",
      sizeLabel: "39",
      conditionCode: "GOOD",
      conditionLabel: "Bon état",
      price: 15,
      totalPrice: 16.45,
      currency: "EUR",
      sellerLogin: "jurgenvb",
    });
  });
  it("keeps a row without a size", () => {
    expect(parseSearchItem({ ...RAW, item_box: { first_line: "Nike", second_line: "Neuf avec étiquette" } })).toMatchObject({ sizeLabel: null, conditionCode: "NEW_TAGS" });
  });
  it("refuses a row without id or price", () => {
    expect(parseSearchItem({ title: "x" })).toBeNull();
    expect(parseSearchItem({ ...RAW, price: {} })).toBeNull();
  });
});

describe("conditionCodeOf", () => {
  it("maps the French labels", () => {
    expect(conditionCodeOf("Neuf sans étiquette")).toBe("NEW");
    expect(conditionCodeOf("Très bon état")).toBe("VERY_GOOD");
    expect(conditionCodeOf("Satisfaisant")).toBe("FAIR");
    expect(conditionCodeOf("42")).toBeNull();
  });
});

describe("refusal", () => {
  it("ALL: passes when every word is in the title or the brand", () => {
    expect(refusal(listing({ title: "Dunk Low Panda", brand: "Nike" }), RULES)).toBeNull();
    expect(refusal(listing({ title: "Dunk Low noir et blanc", brand: "Nike" }), RULES)).toBe("mots absents");
    expect(refusal(listing({ title: "Nike Dunk Lowrider Panda" }), RULES)).toBe("mots absents");
  });
  it("ANY: keeps whatever Vinted returned, except sellers abroad", () => {
    expect(refusal(listing({ title: "Cuissardes en daim", brand: "My Botega" }), { ...RULES, query: "botte cavalière", matchMode: "ANY" })).toBeNull();
    expect(refusal(listing({ title: "Botas altas con cremallera", brand: "My Botega" }), { ...RULES, query: "botte cavalière", matchMode: "ANY" })).toMatch("étranger");
  });
  it("SOME: the main word is in the title, so titles in another language drop out", () => {
    const r = { ...RULES, query: "botte cavalière", matchMode: "SOME" as const };
    expect(refusal(listing({ title: "Bottes hautes à lacets Max Mara", brand: "Max Mara" }), r)).toBeNull();
    expect(refusal(listing({ title: "Botas altas con cremallera", brand: "My Botega" }), r)).toBe("mots absents");
    expect(refusal(listing({ title: "Damen Overknee-Stiefel in Cognacbraun", brand: "Shein" }), r)).toBe("mots absents");
  });
  it("SOME: the main word is the first one that says something", () => {
    const r = { ...RULES, query: "manteau long en laine", matchMode: "SOME" as const };
    expect(refusal(listing({ title: "Pull long en laine", brand: "Zara" }), r)).toBe("mots absents");
    expect(refusal(listing({ title: "Manteau vintage caban rouge", brand: "Vintage" }), r)).toBeNull();
    const bag = { ...RULES, query: "sac cuir / the genuine leather", matchMode: "SOME" as const };
    expect(refusal(listing({ title: "Vintage Brown Leather Biker Jacket", brand: "Vintage Dressing" }), bag)).toBe("mots absents");
    expect(refusal(listing({ title: "Sac à main", brand: "Mango" }), bag)).toBeNull();
    expect(refusal(listing({ title: "Pochette The Genuine Leather", brand: "The Genuine Leather" }), bag)).toBeNull();
    expect(refusal(listing({ title: "Borsa a mano in vera pelle", brand: "The Genuine Leather" }), bag)).toMatch("étranger");
  });
  it("SOME: the brand she named is not enough when she also named the item", () => {
    const r = { ...RULES, query: "doudoune/puffer ralph lauren", matchMode: "SOME" as const };
    expect(refusal(listing({ title: "Polo Ralph Lauren Daunenjacke Winterjacke", brand: "Polo Ralph Lauren" }), r)).toBe("mots absents");
    expect(refusal(listing({ title: "Doudoune Ralph lauren", brand: "Ralph Lauren" }), r)).toBeNull();
    expect(refusal(listing({ title: "Polo Ralph Lauren Shiny Black Puffer Jacket", brand: "Ralph Lauren" }), r)).toBeNull();
  });
  it("SOME: a brand-only search passes on the brand", () => {
    const r = { ...RULES, query: "ugg", matchMode: "SOME" as const };
    expect(refusal(listing({ title: "Bottines fourrées marron", brand: "UGG" }), r)).toBeNull();
    expect(refusal(listing({ title: "Bottines fourrées marron", brand: "Inuikii" }), r)).toBe("mots absents");
  });
  it("forgives a plural and a one-letter typo", () => {
    expect(hasWord(["mocassins", "cuir"], "moccassin")).toBe(true);
    expect(hasWord(["bottes"], "botte")).toBe(true);
    expect(hasWord(["bottines"], "botte")).toBe(false);
    expect(hasWord(["sacs"], "sac")).toBe(true);
    expect(hasWord(["sec"], "sac")).toBe(false);
  });
  it("applies excluded words, sizes, conditions and price bounds", () => {
    expect(refusal(listing(), { ...RULES, excludeWords: ["gs"] })).toMatch("exclu");
    expect(refusal(listing(), { ...RULES, sizes: ["42"] })).toBe("taille");
    expect(refusal(listing({ sizeLabel: "M / 39 / 6" }), { ...RULES, sizes: ["39"] })).toBeNull();
    expect(refusal(listing({ sizeLabel: "42,5" }), { ...RULES, sizes: ["42.5"] })).toBeNull();
    expect(refusal(listing(), { ...RULES, conditions: ["NEW", "NEW_TAGS"] })).toBe("état");
    expect(refusal(listing(), { ...RULES, maxPrice: 16 })).toBe("prix trop haut");
    expect(refusal(listing(), { ...RULES, maxPrice: 16.45 })).toBeNull();
  });
});

describe("her list", () => {
  it("a slash glued to a word swaps that word, a spaced slash splits the search", () => {
    expect(expandQueries("Doudoune/puffer Ralph Lauren (unisexe)")).toEqual(["doudoune ralph lauren", "puffer ralph lauren"]);
    expect(expandQueries("Doudoune/ puffer Ralph Lauren")).toEqual(["doudoune ralph lauren", "puffer ralph lauren"]);
    expect(expandQueries("sac cuir / the genuine leather")).toEqual(["sac cuir", "the genuine leather"]);
    expect(expandQueries("Bottes fourrure/fourré")).toEqual(["bottes fourrure", "bottes fourré"]);
    expect(expandQueries("Botte haute")).toEqual(["botte haute"]);
    expect(expandQueries("a/b/c/d/e x")).toHaveLength(4);
    expect(expandQueries(" / ")).toEqual([]);
  });
  it("reads a pasted note: bullets and duplicates dropped", () => {
    expect(searchLines("– botte à talon plat\n- Botte cavalière\n• Ugg\n\n1. Veste en cuir (unisexe)\n– ugg")).toEqual(["botte à talon plat", "Botte cavalière", "Ugg", "Veste en cuir (unisexe)"]);
  });
  it("guesses a category from the words", () => {
    expect(guessCategory("Bottes fourrure/fourré")).toBe("Chaussures");
    expect(guessCategory("Moccassin cuir homme")).toBe("Chaussures");
    expect(guessCategory("Doudoune/puffer Moncler")).toBe("Vêtements");
    expect(guessCategory("sac cuir / the genuine leather")).toBe("Sacs");
    expect(guessCategory("montre casio")).toBeNull();
  });
});

describe("reference prices and profit", () => {
  const product = {
    variants: [
      { base_size: "6.5", sizes: [{ size: "US M 6.5", type: "us m" }, { size: "EU 39", type: "eu" }], price: [{ lowest_ask: 120 }, { lowest_ask: 0 }, { lowest_ask: 131 }] },
      { base_size: "7", sizes: [{ size: "EU 40", type: "eu" }], price: [{ lowest_ask: 0 }] },
      { base_size: "8", sizes: [{ size: "EU 41", type: "eu" }], price: [{ lowest_ask: 100 }] },
    ],
  };
  const ref = refPricesFromStockx(product, "CH", "CHF", new Date("2026-12-20T10:00:00Z"));
  it("keeps the lowest ask per EU size and skips sizes without an ask", () => {
    expect(ref.bySize).toEqual({ "39": 120, "41": 100 });
    expect(ref.fallback).toBe(110);
  });
  const ctx = { resaleCurrency: "CHF", eurToResale: 0.94, shippingEur: 4 };
  const rules = { resaleMode: "STOCKX", resalePrice: null, resalePercent: 85, minProfit: 20, refPrices: ref };
  it("uses the price of the listing's size", () => {
    const e = estimate(listing(), rules, ctx);
    // 120 × 0.85 − (16.45 + 4) × 0.94 = 102 − 19.22
    expect(e).toEqual({ refPrice: 120, refCurrency: "CHF", refBySize: true, profit: 82.78 });
    expect(isWorthIt(e, rules)).toBe(true);
  });
  it("falls back to the median when the size is unknown", () => {
    expect(estimate(listing({ sizeLabel: null }), rules, ctx)).toMatchObject({ refPrice: 110, refBySize: false });
  });
  it("refuses a listing under the minimum profit, and one without any reference", () => {
    const e = estimate(listing({ totalPrice: 95 }), rules, ctx);
    expect(e.profit).toBeLessThan(20);
    expect(isWorthIt(e, rules)).toBe(false);
    const none = estimate(listing(), { ...rules, refPrices: null }, ctx);
    expect(none.profit).toBeNull();
    expect(isWorthIt(none, rules)).toBe(false);
  });
  it("keeps everything when the watch has no price reference", () => {
    const r = { ...rules, resaleMode: "NONE" };
    expect(isWorthIt(estimate(listing(), r, ctx), r)).toBe(true);
  });
  it("manual resale price", () => {
    expect(estimate(listing(), { ...rules, resaleMode: "MANUAL", resalePrice: 50, resalePercent: 100 }, { ...ctx, eurToResale: 1 }).profit).toBe(29.55);
  });
});

describe("usual Vinted price", () => {
  const now = new Date("2026-12-20T10:00:00Z");
  const some = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ itemId: String(1000 + from + i), totalPrice: 20 + from + i }));
  it("gives no price under 8 comparable listings", () => {
    const ref = vintedMarketRef(null, some(7), "EUR", now);
    expect(ref.fallback).toBeNull();
    expect(ref.sample).toHaveLength(7);
  });
  it("is the median of the sample, each listing counted once across polls", () => {
    const first = vintedMarketRef(null, some(9), "EUR", now); // 20..28
    expect(first).toMatchObject({ market: "VINTED", currency: "EUR", fallback: 24 });
    const second = vintedMarketRef(first, [...some(9), ...some(2, 9)], "EUR", now); // 20..30
    expect(second.sample).toHaveLength(11);
    expect(second.fallback).toBe(25);
  });
  it("starts again from a StockX reference", () => {
    const stockx = { market: "FR", currency: "EUR", fetchedAt: "", bySize: { "39": 100 }, fallback: 100 };
    expect(vintedMarketRef(stockx, some(3), "EUR", now).sample).toHaveLength(3);
  });
  it("profit against the usual price: no selling fee, shipping paid once", () => {
    const ref = vintedMarketRef(null, some(9), "EUR", now);
    const rules = { resaleMode: "VINTED", resalePrice: null, resalePercent: 100, minProfit: 5, refPrices: ref };
    const ctx = { resaleCurrency: "EUR", eurToResale: 1, shippingEur: 4 };
    const cheap = estimate(listing({ totalPrice: 12 }), rules, ctx);
    expect(cheap).toMatchObject({ refPrice: 24, refCurrency: "EUR", profit: 8 });
    expect(isWorthIt(cheap, rules)).toBe(true);
    expect(isWorthIt(estimate(listing({ totalPrice: 18 }), rules, ctx), rules)).toBe(false);
    // Resale currency CHF (StockX watches) changes nothing here: both sides are euros.
    expect(estimate(listing({ totalPrice: 12 }), rules, { ...ctx, resaleCurrency: "CHF", eurToResale: 0.93 }).profit).toBe(8);
    const thin = { ...rules, refPrices: vintedMarketRef(null, some(3), "EUR", now) };
    expect(isWorthIt(estimate(listing({ totalPrice: 1 }), thin, ctx), thin)).toBe(false);
  });
});

describe("parseInput", () => {
  it("reads a Vinted listing link", () => {
    expect(parseInput("regarde https://www.vinted.fr/items/11277750252-nike-dunk-low-panda?referrer=catalog")).toMatchObject({ kind: "vinted-item", region: "FR", itemId: "11277750252" });
  });
  it("reads a Vinted search link with its price and notes the filters it cannot keep", () => {
    expect(parseInput("https://www.vinted.be/catalog?search_text=sac%20longchamp&price_to=40&brand_ids[]=12")).toMatchObject({ kind: "vinted-search", region: "BE", query: "sac longchamp", maxPrice: 40, ignoredFilters: true });
  });
  it("reads a StockX link with or without a locale", () => {
    expect(parseInput("https://stockx.com/fr-fr/nike-dunk-low-retro-white-black-2021")).toMatchObject({ kind: "stockx", slug: "nike-dunk-low-retro-white-black-2021" });
    expect(parseInput("https://stockx.com/air-jordan-4-retro-white-cement-2025?size=9")).toMatchObject({ kind: "stockx", slug: "air-jordan-4-retro-white-cement-2025" });
  });
  it("takes anything else as words", () => {
    expect(parseInput("  sac   longchamp ")).toEqual({ kind: "text", query: "sac longchamp" });
  });
});

describe("helpers", () => {
  it("builds a short search from a product title", () => {
    expect(queryFromTitle("Nike Dunk Low Retro White Black Panda (2021)")).toBe("Nike Dunk Low White Black Panda");
  });
  it("normalizes sizes", () => {
    expect(normSize("EU 42,5")).toBe("42.5");
    expect(normSize(" m ")).toBe("M");
  });
  it("stretches the interval to the daily budget, spent over the awake hours", () => {
    expect(pollIntervalSec(1, 1200)).toBe(120);
    expect(pollIntervalSec(5, 1200)).toBe(360);
    expect(pollIntervalSec(20, 1200)).toBe(1440);
    expect(pollIntervalSec(0, 1200)).toBe(120);
    expect(pollIntervalSec(20, 1200, 120, 18)).toBe(1080);
  });
  it("quiet hours in Paris time", () => {
    const q = parseQuietHours("1-7");
    expect(q).toEqual({ from: 1, to: 7 });
    expect(quietLength(q)).toBe(6);
    expect(isQuiet(new Date("2026-12-20T02:30:00Z"), q)).toBe(true); // 03:30 in Paris
    expect(isQuiet(new Date("2026-12-20T06:30:00Z"), q)).toBe(false); // 07:30
    expect(isQuiet(new Date("2026-12-20T23:30:00Z"), q)).toBe(false); // 00:30
    const night = parseQuietHours("23-6");
    expect(quietLength(night)).toBe(7);
    expect(isQuiet(new Date("2026-12-20T22:30:00Z"), night)).toBe(true);
    expect(parseQuietHours("off")).toBeNull();
    expect(isQuiet(new Date(), null)).toBe(false);
  });
  it("builds the checkout link on the storefront of the watch", () => {
    expect(vintedCheckoutUrl("BE", "123")).toBe("https://www.vinted.be/transaction/buy/new?source_screen=item&transaction%5Bitem_id%5D=123");
  });
});

describe("id clock", () => {
  const H = 3_600_000;
  const t0 = Date.parse("2026-12-20T08:00:00Z");
  it("knows nothing before the first check, then uses the default rate", () => {
    const now = new Date(t0);
    expect(estimateListedAt("11278000000", null, now)).toEqual(now);
    const clock = addClockSample(null, t0, "11278000000");
    expect(idsPerHour(clock)).toBe(DEFAULT_IDS_PER_HOUR);
    const age = now.getTime() - estimateListedAt(String(11278000000 - 2 * DEFAULT_IDS_PER_HOUR), clock, now).getTime();
    expect(Math.round(age / H)).toBe(2);
  });
  it("learns the rate from the best id of each hour, not from a quiet search", () => {
    let clock = null as ReturnType<typeof addClockSample> | null;
    for (let h = 0; h <= 4; h += 1) {
      clock = addClockSample(clock, t0 + h * H, String(11_000_000_000 + h * 600_000));
      clock = addClockSample(clock, t0 + h * H + 60_000, "10900000000"); // a quiet search's newest listing, days old
    }
    expect(Math.round(idsPerHour(clock))).toBe(600_000);
    const now = new Date(t0 + 4 * H);
    const listed = estimateListedAt(String(11_000_000_000 + 4 * 600_000 - 1_800_000), clock, now);
    expect((now.getTime() - listed.getTime()) / H).toBeCloseTo(3, 1);
  });
  it("never puts a listing in the future and forgets samples older than 3 days", () => {
    const clock = addClockSample(addClockSample(null, t0 - 4 * 86_400_000, "1"), t0, "11278000000");
    expect(clock.samples).toHaveLength(1);
    expect(estimateListedAt("11279000000", clock, new Date(t0)).getTime()).toBe(t0);
  });
});

describe("phone messages of the monitor", () => {
  const seen = new Date("2026-12-29T18:00:00Z");
  const old = new Date("2026-12-20T00:00:00Z");
  it("rings a listing put online less than 3 h before, never the history found by the first check", () => {
    expect(ringsPhone(new Date("2026-12-29T17:30:00Z"), seen, old)).toBe(true);
    expect(ringsPhone(new Date("2026-12-29T14:00:00Z"), seen, old)).toBe(false);
    expect(ringsPhone(new Date("2026-12-29T17:30:00Z"), seen, new Date("2026-12-29T17:55:00Z"))).toBe(false);
    expect(ringsPhone(null, seen, old)).toBe(false);
  });
  it("one message for all searches", () => {
    const h = (watchName: string, totalPrice: number) => ({ title: `${watchName} boots`, totalPrice, photoUrl: null, watchName });
    expect(ringTitle([h("Ash", 20), h("Ash", 30)])).toBe("2 nouveaux articles · Ash");
    expect(ringTitle([h("Ash", 20), h("Ganni", 30)])).toBe("2 nouveaux articles");
    expect(ringBody([h("Ash", 20), h("Ganni", 12.5), h("Ganni", 30)])).toBe("Ganni 2 · Ash 1\nÀ partir de 12,50 €\n• Ash boots\n• Ganni boots\n• Ganni boots");
  });
});
