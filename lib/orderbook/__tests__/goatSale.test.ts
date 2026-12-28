import { describe, expect, it, vi } from "vitest";
import { goatSaleTag, loadElsewhereTags } from "../elsewhereTag";
import { goatOrderMessage, inAlertHours, runGoatOrderPass, type AlertUnit } from "../goatOrderAlert";
import { goatSalesOf, styleOfSku } from "../goatSale";

const NOW = new Date("2026-12-28T12:00:00Z");
const use = { chf: 188.2, usd: 130, size: "12", stx: 224, price: 224, stock: 3 };
/** A database that answers the three reads of goatSalesOf. */
const db = (o: { inUse?: boolean } = {}) => ({
  priceObservation: { findMany: async () => [] },
  $queryRawUnsafe: vi.fn(async (sql: string) => {
    if (sql.includes('FROM "SupplierVariant"')) return [{ gtin: "0196153830172", id: "stx_v1" }];
    if (sql.includes('p."styleId" AS style')) return [{ style: "IH4387", size: "45 1/3", id: "stx_v2" }, { style: "IH4387", size: "46", id: "stx_v3" }];
    return o.inUse === false ? [] : ["v1", "v2"].map((variantId) => ({ variantId, goatId: 7, slug: "dunk-low", name: "Dunk Low", use }));
  }),
});
const unit = (o: Partial<AlertUnit> = {}): AlertUnit => ({ id: "u1", gtin: "196153830172", sku: "DV7411-400-39", sizeLabel: "39", orderRef: "#9001", productName: "Nike Dunk Low", express: false, orderedAt: NOW, ...o });

describe("a pair sold at a GOAT price", () => {
  it("is found by barcode, whatever its spelling", async () => {
    expect((await goatSalesOf(db(), [unit()])).get("u1")).toEqual({ usd: 130, chf: 188.2, sizeUs: "12", url: "https://www.goat.com/sneakers/dunk-low", goatId: 7, slug: "dunk-low" });
  });

  it("without a barcode, by style id and size: another size of the model is not it", async () => {
    const units = [unit({ id: "a", gtin: null, sku: "IH4387-45 1/3", sizeLabel: "45 1/3" }), unit({ id: "b", gtin: null, sku: "IH4387-46", sizeLabel: "46" })];
    expect([...(await goatSalesOf(db(), units)).keys()]).toEqual(["a"]);
    expect(styleOfSku("STX_196153830172", null)).toBeNull();
  });

  it("the row says « À acheter sur GOAT »; an express sale and a pair no longer on GOAT say nothing", async () => {
    const row = { id: "u1", gtin: "196153830172", sku: null, productName: "Nike Dunk Low", sizeLabel: "39", saleChf: 263 };
    const tags = async (d: unknown, r: object) => (await loadElsewhereTags(d as never, [{ ...row, ...r }], { now: NOW })).get("u1");
    expect(await tags(db(), {})).toMatchObject({ label: "À acheter sur GOAT ≈ 188 CHF · US 12", url: "https://www.goat.com/sneakers/dunk-low", fits: true });
    expect(await tags(db(), { express: true })).toBeUndefined();
    expect(await tags(db({ inUse: false }), {})).toBeUndefined();
  });

  it("a clothing size is written as on the GOAT page", () => {
    expect(goatSaleTag({ usd: 57, chf: 120, sizeUs: "s", url: "x", goatId: 7, slug: null }, null, NOW).label).toBe("À acheter sur GOAT ≈ 120 CHF · S");
  });

  it("above the sale + 10 % the tag is greyed and does not say to buy there", () => {
    expect(goatSaleTag({ usd: 130, chf: 188, sizeUs: "12", url: "x", goatId: 7, slug: null }, 150, NOW)).toMatchObject({ fits: false, label: "GOAT ≈ 188 CHF · US 12" });
  });
});

describe("the phone", () => {
  const sale = { usd: 130, chf: 188.2, sizeUs: "12", url: "https://www.goat.com/sneakers/dunk-low", goatId: 7, slug: "dunk-low" };
  const deps = (units: AlertUnit[], toBuy: string[]) => ({ openUnits: async () => units, sales: async (us: AlertUnit[]) => new Map(us.map((u) => [u.id, sale])), toBuy: vi.fn(async () => new Set(toBuy)), notify: vi.fn(async () => true) });

  it("rings for a pair to buy, not for one bought or on our shelf, express, or older than 72 h", async () => {
    const old = new Date(NOW.getTime() - 73 * 3_600_000);
    const d = deps([unit(), unit({ id: "bought" }), unit({ id: "x", express: true }), unit({ id: "old", orderedAt: old })], ["u1", "x", "old"]);
    expect(await runGoatOrderPass(d, NOW)).toEqual({ onGoat: 2, sent: 1 });
    expect(d.notify).toHaveBeenCalledTimes(1);
  });

  it("does not build the to-do list when no order is on a GOAT price", async () => {
    const d = { ...deps([unit()], ["u1"]), sales: async () => new Map() };
    expect(await runGoatOrderPass(d, NOW)).toEqual({ onGoat: 0, sent: 0 });
    expect(d.toBuy).not.toHaveBeenCalled();
  });

  it("says the size as GOAT writes it, the price all in, opens the GOAT page, once per pair", () => {
    const m = goatOrderMessage(unit(), sale);
    expect(m.message).toContain("taille US 12, 130 USD, soit environ 188 CHF");
    expect(m).toMatchObject({ title: "À acheter sur GOAT : #9001", click: sale.url, dedupeKey: "goat-order:u1" });
  });

  it("stays quiet at night in Zurich", () => {
    expect([inAlertHours(new Date("2026-12-28T06:30:00Z")), inAlertHours(new Date("2026-12-28T07:30:00Z")), inAlertHours(new Date("2026-12-28T21:30:00Z"))]).toEqual([false, true, false]);
  });
});
