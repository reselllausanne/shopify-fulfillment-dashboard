import { describe, expect, it } from "vitest";
import type { PriceDb } from "@/lib/priceObservations/store";
import type { BuyableOffer } from "../buyElsewhere";
import { observationsFromSearch, whereToBuyKey } from "../buyElsewhereStore";
import { chooseElsewhereTag, goatKeyOf, latestGoat, loadElsewhereTags, type GoatSeen } from "../elsewhereTag";

const model = { usdChf: 0.8, shipUsd: 50, vat: 0.081, importFeeChf: 20, minSavingChf: 30, minSavingPct: 0.12 };
const AT = new Date("2026-12-21T10:00:00Z");
const HOUR = 3_600_000;

const offer = (o: Partial<BuyableOffer> = {}): BuyableOffer => ({
  seller: "Ochsner Sport",
  title: "Nike Dunk Low Retro",
  url: "https://www.ochsnersport.ch/p/dunk",
  checkoutUrl: "https://www.ochsnersport.ch/cart/42:1",
  direct: true,
  verdict: "GTIN_IN_STOCK",
  price: 110,
  currency: "CHF",
  sizeSeen: "42",
  evidence: "",
  isSelf: false,
  priceChf: 110,
  shipChf: null,
  delivery: { CH: true, FR: null, source: "page" },
  ...o,
});
// 100 USD ask → (100 + 50) × 0.8 × 1.081 + 20 = 149.72 CHF.
const goat = (askUsd: number | null = 100): GoatSeen => ({ askUsd, url: "https://www.goat.com/sneakers/dunk-low", at: AT.toISOString() });

describe("chooseElsewhereTag: one tag per row, nothing when nothing is known", () => {
  it("a sure shop offer within the sale + 10 % is « Trouvée », with its cart link", () => {
    const t = chooseElsewhereTag({ offers: [offer({ shipChf: 9 })], offersAt: AT.toISOString(), goat: null, saleChf: 120, model });
    expect(t).toMatchObject({ source: "shop", label: "Trouvée : Ochsner Sport 119 CHF", url: "https://www.ochsnersport.ch/cart/42:1", fits: true, totalChf: 119 });
  });

  it("GOAT shows its all-in estimate, linked to the GOAT product", () => {
    const t = chooseElsewhereTag({ offers: [], offersAt: null, goat: goat(), saleChf: 160, model });
    expect(t).toMatchObject({ source: "goat", label: "GOAT ≈ 150 CHF", url: "https://www.goat.com/sneakers/dunk-low", fits: true, totalChf: 149.72 });
  });

  it("both within the sale + 10 %: the cheaper wins", () => {
    expect(chooseElsewhereTag({ offers: [offer({ priceChf: 155 })], offersAt: AT.toISOString(), goat: goat(), saleChf: 200, model })?.source).toBe("goat");
    expect(chooseElsewhereTag({ offers: [offer({ priceChf: 130 })], offersAt: AT.toISOString(), goat: goat(), saleChf: 200, model })?.source).toBe("shop");
  });

  it("a shop above the sale + 10 % is not offered; GOAT above it is still shown, greyed", () => {
    const t = chooseElsewhereTag({ offers: [offer({ priceChf: 300 })], offersAt: AT.toISOString(), goat: goat(), saleChf: 100, model });
    expect(t).toMatchObject({ source: "goat", fits: false });
    expect(t?.title).toContain("au-dessus de la vente + 10 %");
  });

  it("GOAT within the cap beats a greyed one, a shop that fits beats GOAT above the cap", () => {
    const t = chooseElsewhereTag({ offers: [offer({ priceChf: 170 })], offersAt: AT.toISOString(), goat: goat(), saleChf: 160, model });
    // shop 170 ≤ 176 fits; GOAT 149.72 fits too and is cheaper.
    expect(t?.source).toBe("goat");
    const u = chooseElsewhereTag({ offers: [offer({ priceChf: 120 })], offersAt: AT.toISOString(), goat: goat(200), saleChf: 120, model });
    expect(u).toMatchObject({ source: "shop", fits: true });
  });

  it("unsure offers, offers that do not deliver CH/FR, our own shop and GOAT without an ask give nothing", () => {
    const offers = [offer({ verdict: "UNVERIFIED" }), offer({ delivery: { CH: false, FR: false, source: "shopify" } }), offer({ isSelf: true })];
    expect(chooseElsewhereTag({ offers, offersAt: AT.toISOString(), goat: goat(null), saleChf: 200, model })).toBeNull();
    expect(chooseElsewhereTag({ offers: [], offersAt: null, goat: null, saleChf: 200, model })).toBeNull();
  });

  it("sale unknown: the cheapest sure offer, neither green-lit nor greyed", () => {
    const t = chooseElsewhereTag({ offers: [offer({ priceChf: 400 }), offer({ seller: "Zalando", priceChf: 380 })], offersAt: AT.toISOString(), goat: null, saleChf: null, model });
    expect(t).toMatchObject({ source: "shop", label: "Trouvée : Zalando 380 CHF", fits: null });
  });
});

describe("goatKeyOf / latestGoat", () => {
  it("keys a pair by its barcode, else by style id and size; a channel key is no style id", () => {
    expect(goatKeyOf({ gtin: "193658088657", sku: "CJ1679-101-41", sizeLabel: "41" })).toBe("g:0193658088657");
    expect(goatKeyOf({ gtin: null, sku: "CJ1679-101-41", sizeLabel: "41" })).toBe("s:cj1679101|41");
    expect(goatKeyOf({ gtin: null, sku: "STX_196565724373", sizeLabel: null })).toBeNull();
  });

  it("keeps the newest row of each key and ignores rows that are not GOAT asks", () => {
    const m = latestGoat([
      { url: "https://www.goat.com/sneakers/a", price: "120", observedAt: new Date(AT.getTime()), details: { goat: 1, key: "g:1" } },
      { url: "https://www.goat.com/sneakers/a", price: "150", observedAt: new Date(AT.getTime() - HOUR), details: { goat: 1, key: "g:1" } },
      { url: null, price: null, observedAt: AT, details: { goat: 1, key: "g:2" } },
      { url: "x", price: 1, observedAt: AT, details: { wtb: 1, search: "g:3" } },
    ]);
    expect(m.get("g:1")?.askUsd).toBe(120);
    expect(m.get("g:2")).toMatchObject({ askUsd: null, url: "https://www.goat.com" });
    expect(m.size).toBe(2);
  });
});

describe("loadElsewhereTags: from what is stored, never an error", () => {
  const unit = { id: "u1", gtin: "4006381333931", sku: "DD1391-100", productName: "Nike Dunk Low Retro", sizeLabel: "42", saleChf: 130 };
  const key = whereToBuyKey({ gtin: unit.gtin, name: unit.productName, size: unit.sizeLabel });
  const searchRows = observationsFromSearch({
    key,
    run: "r1",
    at: new Date(AT.getTime() - 2 * HOUR),
    input: { gtin: unit.gtin, sku: unit.sku, name: unit.productName, size: unit.sizeLabel },
    result: { offers: [offer({ priceChf: 125, shipChf: 10 })], listings: [], dropped: 0, checked: 1, query: "Nike Dunk Low", size: "42", notes: [] },
    observedBy: "test",
  });
  const goatRows = [{ url: "https://www.goat.com/sneakers/dunk", price: 200, observedAt: new Date(AT.getTime() - HOUR), details: { goat: 1, key: "g:4006381333931" } }];
  const db = (rows: { search: unknown[]; goat: unknown[] }) =>
    ({ priceObservation: { findMany: async (args: { where: { sourceKind: unknown } }) => (args.where.sourceKind === "goat" ? rows.goat : rows.search) } }) as unknown as PriceDb;

  it("gives the stored shop offer to the unit, cheapest that fits", async () => {
    const tags = await loadElsewhereTags(db({ search: searchRows, goat: goatRows }), [unit], { now: AT, model });
    // shop 135 ≤ 143 fits; GOAT (200 + 50) × 0.8 × 1.081 + 20 = 236.2 does not.
    expect(tags.get("u1")).toMatchObject({ source: "shop", label: "Trouvée : Ochsner Sport 135 CHF", fits: true });
  });

  it("a search older than 48 h is not shown", async () => {
    const tags = await loadElsewhereTags(db({ search: searchRows, goat: [] }), [unit], { now: new Date(AT.getTime() + 49 * HOUR), model });
    expect(tags.size).toBe(0);
  });

  it("a failing or slow database gives no tag", async () => {
    const failing = { priceObservation: { findMany: async () => Promise.reject(new Error("down")) } } as unknown as PriceDb;
    expect((await loadElsewhereTags(failing, [unit], { now: AT, model })).size).toBe(0);
    const slow = { priceObservation: { findMany: () => new Promise(() => undefined) } } as unknown as PriceDb;
    expect((await loadElsewhereTags(slow, [unit], { now: AT, model, timeoutMs: 20 })).size).toBe(0);
  });
});
