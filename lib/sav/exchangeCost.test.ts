import { beforeEach, describe, expect, it, vi } from "vitest";

const { owned, precheck, goat, asks, prismaMock } = vi.hoisted(() => ({ owned: vi.fn(), precheck: vi.fn(), goat: vi.fn(), asks: vi.fn(), prismaMock: { supplierVariant: { findFirst: vi.fn() }, kickDBVariant: { findMany: vi.fn() } } }));
vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn(async () => { throw new Error("down"); }) }));
vi.mock("@/lib/stockxAutoCheckout/precheckAvailability", () => ({ precheckStockxBuyability: (...a: any[]) => precheck(...a), isStockxAutoBuyExcluded: ({ title }: any) => ({ excluded: /essentials/i.test(title ?? "") }) }));
vi.mock("@/lib/stockxBuyer/ownedStock", async (original) => ({ ...(await original<object>()), loadOwnedStockIndex: () => owned() }));
vi.mock("@/lib/stockxBuyer/goatWatch", async (original) => ({ ...(await original<object>()), fetchGoatProducts: (...a: any[]) => goat(...a), fetchGoatLiveAsks: (...a: any[]) => asks(...a) }));

import { goatCostModelFromEnv } from "@/lib/stockxBuyer/goatWatch";
import { choosePurchase, purchaseCostOf, purchaseCosts, sameReference, stockxUsSize } from "./exchangeCost";

process.env.GOAT_USD_CHF = "0.8648";
const model = goatCostModelFromEnv();
const BARCODE: Record<string, string> = { "43": "195244000043", "45": "195244000045", "39": "195244000039" };
const US: Record<string, string> = { "43": "m 9.5", "45": "m 11", "39": "m 6.5" };
const size = (s: string, price: number, over = {}) => ({ variantId: `v${s}`, sku: `AV3595-400-${s}`, barcode: BARCODE[s] ?? null, size: s, price, available: true, ...over });
const shox = (over = {}) => [{ id: 1614014, sku: "AV3595 400", slug: "shox", name: "Nike Shox TL 'Hyper Royal'", gender: "men", url: "https://goat.com/sneakers/shox", variants: [], ...over }];
const chart = (over: Record<string, string> = {}) => Object.keys(BARCODE).map((s) => ({ gtin: `0${BARCODE[s]}`, sizeUs: over[s] ?? US[s], sizeEu: s }));
let day = 0;
/** Every test a week later than the one before: nothing kept from it. */
const later = () => Date.UTC(2027, 0, 1) + (day += 7) * 86_400_000;
/** The size the SAV picked: GOAT may be asked. */
const picked = (now: number) => ({ goat: true, now });

beforeEach(() => {
  vi.clearAllMocks();
  owned.mockResolvedValue({ gtins: new Set(), skus: new Set() });
  prismaMock.kickDBVariant.findMany.mockResolvedValue(chart());
  goat.mockResolvedValue(shox());
  asks.mockResolvedValue(new Map([["9.5", 150], ["11", 119], ["6.5", 2000]]));
  precheck.mockImplementation(async ({ line }: any) => ({ expectedBuyChf: ({ "43": 348.63, "45": 156.1 } as Record<string, number>)[line.sizeEU] ?? null }));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("choosePurchase", () => {
  const pick = (stockxChf: number | null, goatChf: number | null, sitePrice = 459, paid: number | null = 176.4) => choosePurchase({ sitePrice, paid, stockxChf, goatChf, url: "https://goat", model });
  it("GOAT when it saves enough, or when StockX has none", () => {
    expect(pick(348.63, 206.97)).toMatchObject({ source: "GOAT", chf: 206.97, stockxChf: 348.63, url: "https://goat" });
    expect(pick(null, 206.97)).toMatchObject({ source: "GOAT" });
    expect(pick(348.63, 330)).toMatchObject({ source: "StockX", url: null });
  });
  it("StockX buys by itself: kept when the customer pays nothing more either way", () => {
    expect(pick(220, 170)).toMatchObject({ source: "StockX", chf: 220 });
    expect(pick(220, 170, 459, 120)).toMatchObject({ source: "GOAT" });
  });
  it("a price far above ours is no place to buy", () => {
    expect(pick(null, 2385, 352)).toBeNull();
    expect(pick(null, null)).toBeNull();
  });
});

describe("the right shoe in the right size", () => {
  it("only the very same reference, one of several when there are several", () => {
    const rows = [{ sku: "AV3595" }, { sku: "AV3595 401" }, { sku: "HF2881 302/HF2882 302" }] as any[];
    expect(sameReference(rows, "AV3595-400")).toBeNull();
    expect(sameReference(rows, "HF2882-302 / HF9999-302")).toBe(rows[2]);
  });
  it("reads StockX's US sizes", () => {
    expect(["m 9.5", "w 8", "8W", "5.5Y", "US 10"].map(stockxUsSize)).toEqual([{ size: "9.5", gender: "men" }, { size: "8", gender: "women" }, { size: "8", gender: "women" }, { size: "5.5", gender: "youth" }, { size: "10", gender: "men" }]);
    expect(["", "M", "9.5 / 11", null].map(stockxUsSize)).toEqual([null, null, null, null]);
  });
});

describe("purchaseCosts", () => {
  const shoe = { title: "Nike Shox TL Hyper Royal", paid: 176.4 };
  const sizes = [size("43", 459), size("45", 223), size("39", 352), size("38", 249, { available: false })];

  it("the 43 of #7901: read on GOAT now, with the size to order there; the 45 stays on StockX", async () => {
    const { costs, goatDown } = await purchaseCosts(shoe, sizes, picked(later()));
    expect(goatDown).toBe(false);
    expect(costs.get("v43")).toEqual({ source: "GOAT", chf: 206.97, stockxChf: 348.63, goatChf: 206.97, url: "https://goat.com/sneakers/shox", usd: 150, sizeUs: "9.5" });
    expect(costs.get("v45")).toMatchObject({ source: "StockX", chf: 156.1 });
    expect(costs.has("v39")).toBe(false);
    expect(costs.has("v38")).toBe(false);
    expect(asks).toHaveBeenCalledWith(1614014);
  });

  it("a list of sizes never goes to GOAT: it only says which ones are dear", async () => {
    const list = await purchaseCosts(shoe, sizes, { now: later() });
    expect([...list.dear]).toEqual(["v43", "v39"]);
    expect(list.costs.get("v43")).toMatchObject({ source: "StockX", chf: 348.63 });
    expect(goat).not.toHaveBeenCalled();
  });

  it("a picked size StockX has at a fair price is not looked for on GOAT", async () => {
    expect((await purchaseCosts(shoe, [size("45", 223)], picked(later()))).dear.size).toBe(0);
    expect(goat).not.toHaveBeenCalled();
    expect(asks).not.toHaveBeenCalled();
  });

  it("the price is read again after ten minutes, the product only after a day", async () => {
    const t = later();
    await purchaseCosts(shoe, sizes, picked(t));
    await purchaseCosts(shoe, sizes, picked(t + 5 * 60_000));
    expect(asks).toHaveBeenCalledTimes(1);
    await purchaseCosts(shoe, sizes, picked(t + 11 * 60_000));
    expect(asks).toHaveBeenCalledTimes(2);
    expect(goat).toHaveBeenCalledTimes(1);
  });

  it("any doubt: GOAT is not said, StockX is", async () => {
    const source = async () => (await purchaseCosts(shoe, [size("43", 459)], picked(later()))).costs.get("v43")?.source;
    expect(await source()).toBe("GOAT");
    goat.mockResolvedValueOnce(shox({ sku: "AV3595 401" }));
    expect(await source()).toBe("StockX"); // another colour
    goat.mockResolvedValueOnce(shox({ gender: "women" }));
    expect(await source()).toBe("StockX"); // US 9.5 of a women's shoe
    prismaMock.kickDBVariant.findMany.mockResolvedValueOnce([]);
    expect(await source()).toBe("StockX"); // US size not known
    prismaMock.kickDBVariant.findMany.mockResolvedValueOnce([{ gtin: BARCODE["43"], sizeUs: "m 9.5", sizeEu: "42.5" }]);
    expect(await source()).toBe("StockX"); // the barcode is another EU size
    prismaMock.kickDBVariant.findMany.mockResolvedValueOnce([{ gtin: BARCODE["43"], sizeUs: "m 9.5", sizeEu: "43" }, { gtin: BARCODE["43"], sizeUs: "m 10", sizeEu: "43" }]);
    expect(await source()).toBe("StockX"); // two answers for one barcode
    asks.mockRejectedValueOnce(new Error("down"));
    expect(await source()).toBe("StockX");
  });

  it("GOAT too slow: said, never passed over; what it answers later serves the retry", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (v: unknown) => void;
      goat.mockReturnValueOnce(new Promise((r) => (answer = r)));
      const t = later();
      const first = purchaseCosts(shoe, [size("43", 459)], picked(t));
      await vi.advanceTimersByTimeAsync(9100);
      const slow = await first;
      expect(slow.goatDown).toBe(true);
      expect(slow.costs.get("v43")?.source).toBe("StockX");
      answer(shox());
      await vi.advanceTimersByTimeAsync(10);
      const again = await purchaseCosts(shoe, [size("43", 459)], picked(t + 11_000));
      expect(again).toMatchObject({ goatDown: false });
      expect(again.costs.get("v43")?.source).toBe("GOAT");
      expect(goat).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("what we hold ourselves is not looked for elsewhere: nothing to buy", async () => {
    owned.mockResolvedValue({ gtins: new Set(), skus: new Set(["av3595-400-43"]) });
    expect([...(await purchaseCosts(shoe, [size("43", 459), size("45", 223)], picked(later()))).costs.keys()]).toEqual(["v45"]);
    expect((await purchaseCosts({ title: "Fear of God Essentials Hoodie" }, [size("M", 129)], picked(later()))).costs.size).toBe(0);
  });

  it("our own ids as SKU: the reference comes from the barcode", async () => {
    prismaMock.supplierVariant.findFirst.mockResolvedValue({ supplierSku: "DZ5485-612" });
    await purchaseCosts({ title: "Jordan", paid: 90 }, [size("43", 200, { sku: "0b1c2d3e-aaaa-bbbb-cccc-000000000000-43" })], picked(later()));
    expect(goat).toHaveBeenCalledWith("DZ5485-612");
  });

  it("everything down: cost unknown, never an error", async () => {
    precheck.mockRejectedValue(new Error("db"));
    goat.mockRejectedValue(new Error("down"));
    expect(await purchaseCosts(shoe, [size("43", 459)], picked(later()))).toEqual({ costs: new Map(), dear: new Set(["v43"]), goatDown: true });
    expect(await purchaseCostOf("gid://shopify/ProductVariant/1")).toBeNull();
  });
});
