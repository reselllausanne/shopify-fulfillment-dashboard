import { beforeEach, describe, expect, it, vi } from "vitest";

const { owned, precheck, goat, prismaMock } = vi.hoisted(() => ({ owned: vi.fn(), precheck: vi.fn(), goat: vi.fn(), prismaMock: { supplierVariant: { findFirst: vi.fn() } } }));
vi.mock("@/app/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn(async () => { throw new Error("down"); }) }));
vi.mock("@/lib/stockxAutoCheckout/precheckAvailability", () => ({ precheckStockxBuyability: (...a: any[]) => precheck(...a), isStockxAutoBuyExcluded: ({ title }: any) => ({ excluded: /essentials/i.test(title ?? "") }) }));
vi.mock("@/lib/stockxBuyer/ownedStock", async (original) => ({ ...(await original<object>()), loadOwnedStockIndex: () => owned() }));
vi.mock("@/lib/stockxBuyer/goatWatch", async (original) => ({ ...(await original<object>()), fetchGoatProducts: (...a: any[]) => goat(...a) }));

import { goatCostModelFromEnv } from "@/lib/stockxBuyer/goatWatch";
import { choosePurchase, purchaseCostOf, purchaseCosts } from "./exchangeCost";

const model = goatCostModelFromEnv({} as NodeJS.ProcessEnv);
const size = (s: string, price: number, over = {}) => ({ variantId: `v${s}`, sku: `AV3595-400-${s}`, size: s, price, available: true, ...over });
const shox = [{ sku: "AV3595 400", slug: "shox", name: "Nike Shox TL 'Hyper Royal'", variants: [{ size: 9.5, lowest_ask: 165, available: true }, { size: 11, lowest_ask: 122, available: true }, { size: 6.5, lowest_ask: 2685, available: true }] }];

beforeEach(() => {
  vi.clearAllMocks();
  owned.mockResolvedValue({ gtins: new Set(), skus: new Set() });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("choosePurchase", () => {
  const pick = (stockxChf: number | null, goatChf: number | null, sitePrice = 459) => choosePurchase({ sitePrice, stockxChf, goatChf, url: "https://goat", model });
  it("GOAT only when it saves enough, or when StockX has none", () => {
    expect(pick(348.63, 205.93)).toMatchObject({ source: "GOAT", chf: 205.93, stockxChf: 348.63, url: "https://goat" });
    expect(pick(202.57, 192.1)).toMatchObject({ source: "StockX", chf: 202.57, url: null });
    expect(pick(null, 205.93)).toMatchObject({ source: "GOAT" });
  });
  it("a price far above ours is no place to buy", () => {
    expect(pick(null, 2385, 352)).toBeNull();
    expect(pick(null, null)).toBeNull();
  });
});

describe("purchaseCosts", () => {
  it("one GOAT read for all the sizes, kept for the next time", async () => {
    goat.mockResolvedValue(shox);
    precheck.mockImplementation(async ({ line }: any) => ({ expectedBuyChf: line.sizeEU === "43" ? 348.63 : line.sizeEU === "45" ? 156.1 : null }));
    const sizes = [size("43", 459), size("45", 223), size("39", 352), size("38", 249, { available: false })];
    const costs = await purchaseCosts({ title: "Nike Shox TL Hyper Royal" }, sizes);
    expect(costs.get("v43")).toMatchObject({ source: "GOAT", chf: 205.93 });
    expect(costs.get("v45")).toMatchObject({ source: "StockX", chf: 156.1 });
    expect(costs.has("v39")).toBe(false);
    expect(costs.has("v38")).toBe(false);
    await purchaseCosts({ title: "Nike Shox TL Hyper Royal" }, sizes);
    expect(goat).toHaveBeenCalledTimes(1);
    expect(goat).toHaveBeenCalledWith("AV3595-400");
  });
  it("what we hold ourselves is not looked for elsewhere: nothing to buy", async () => {
    goat.mockResolvedValue(shox);
    precheck.mockResolvedValue({ expectedBuyChf: 300 });
    owned.mockResolvedValue({ gtins: new Set(), skus: new Set(["av3595-400-43"]) });
    const costs = await purchaseCosts({ title: "Nike Shox TL Hyper Royal" }, [size("43", 459), size("45", 223)]);
    expect([...costs.keys()]).toEqual(["v45"]);
    expect((await purchaseCosts({ title: "Fear of God Essentials Hoodie" }, [size("M", 129)])).size).toBe(0);
  });
  it("our own ids as SKU: the reference comes from the barcode", async () => {
    goat.mockResolvedValue([]);
    precheck.mockResolvedValue({ expectedBuyChf: 100 });
    prismaMock.supplierVariant.findFirst.mockResolvedValue({ supplierSku: "DZ5485-612" });
    await purchaseCosts({ title: "Jordan" }, [size("43", 200, { sku: "0b1c2d3e-aaaa-bbbb-cccc-000000000000-43", barcode: "0123456789012" })]);
    expect(goat).toHaveBeenCalledWith("DZ5485-612");
  });
  it("GOAT or StockX down: the other one still answers, never an error", async () => {
    goat.mockRejectedValue(new Error("down"));
    precheck.mockResolvedValue({ expectedBuyChf: 90 });
    expect((await purchaseCosts({ title: "X" }, [size("43", 120, { sku: "ZZ1111-100-43" })])).get("v43")).toMatchObject({ source: "StockX", chf: 90 });
    precheck.mockRejectedValue(new Error("db"));
    expect((await purchaseCosts({ title: "X" }, [size("43", 120, { sku: "ZZ1111-200-43" })])).size).toBe(0);
    expect(await purchaseCostOf("gid://shopify/ProductVariant/1")).toBeNull();
  });
});
