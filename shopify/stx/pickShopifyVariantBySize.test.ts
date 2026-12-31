import { describe, expect, it } from "vitest";
import {
  isPlaceholderKickdbOneSize,
  pickShopifyVariantBySize,
  sizeLabelKey,
  sizesContradict,
  stockxSizeName,
} from "@/shopify/stx/syncShopifyStxPrices";

describe("pickShopifyVariantBySize", () => {
  it("returns the only variant on single-SKU products", () => {
    const variants = [
      {
        id: "1",
        title: "One Size",
        sku: "cb8df497-65d1-4290-a1e4-25b326af604e-OS",
        usSize: { value: null },
      },
    ];
    expect(pickShopifyVariantBySize(variants, null, "US")).toBe(variants[0]);
  });

  it("matches One Size when KickDB has placeholder US size", () => {
    const variants = [
      { title: "42", sku: "x-42", usSize: { value: "9" } },
      {
        title: "One Size",
        sku: "box-OS",
        usSize: { value: null },
      },
    ];
    expect(isPlaceholderKickdbOneSize(null, "US")).toBe(true);
    expect(pickShopifyVariantBySize(variants, null, "US")).toEqual(
      expect.objectContaining({ title: "One Size" })
    );
  });

  it("still matches EU size titles for footwear", () => {
    const variants = [
      { title: "37.5", sku: "a", usSize: { value: "6.5" } },
      { title: "45", sku: "b", usSize: { value: "11" } },
    ];
    expect(pickShopifyVariantBySize(variants, "37.5", "6.5")).toEqual(
      expect.objectContaining({ title: "37.5" })
    );
  });

  it("pairs whole sizes by their exact label when the two-thirds size sits beside them", () => {
    const variants = [
      { title: "38", sku: "a", usSize: { value: "5.5" } },
      { title: "38 2/3", sku: "b", usSize: { value: "6" } },
      { title: "41 1/3", sku: "c", usSize: { value: "8" } },
    ];
    expect(pickShopifyVariantBySize(variants, "38", "5.5")).toBe(variants[0]);
    expect(pickShopifyVariantBySize(variants, "38 2/3", "6")).toBe(variants[1]);
    expect(pickShopifyVariantBySize(variants, "EU 41 1/3", "8")).toBe(variants[2]);
  });

  it("pairs clothing by its letter when the page has no US size, as for every M (2026-12-30)", () => {
    const variants = [
      { title: "S", sku: "a", usSize: { value: "S" } },
      { title: "M", sku: "b", usSize: null },
      { title: "XXL", sku: "c", usSize: null },
      { title: "/L", sku: "d", usSize: null },
    ];
    expect(pickShopifyVariantBySize(variants, null, "US S")).toBe(variants[0]);
    expect(pickShopifyVariantBySize(variants, null, "US M")).toBe(variants[1]);
    expect(pickShopifyVariantBySize(variants, null, "US 2XL")).toBe(variants[2]);
    expect(pickShopifyVariantBySize(variants, null, "US M/L")).toBe(variants[3]);
    expect(pickShopifyVariantBySize(variants, null, "US L")).toBeNull();
    expect(pickShopifyVariantBySize(variants, null, "US 9")).toBeNull();
  });

  it("pairs StockX's own names: tall, Asian, wide, cards (2026-12-30)", () => {
    const page = (titles: string[]) => titles.map((title) => ({ title, sku: null, usSize: null }));
    const v = page(["2XL", "2XLT", "3XLT", "LT", "LT2", "S", "M", "10 Wide", "PSA 10"]);
    const pick = (us: string) => pickShopifyVariantBySize(v, null, us)?.title ?? null;
    expect(["US XXL", "US 2XLT", "US 3XT", "US LT", "US LT2", "ASIA S", "ASIA M", "US M 10 Wide", "US PSA 10"].map(pick)).toEqual(["2XL", "2XLT", "3XLT", "LT", "LT2", "S", "M", "10 Wide", "PSA 10"]);
    expect(pick("US XLT")).toBeNull();
    // A shoe with an EU size is never paired by its US number.
    expect(pickShopifyVariantBySize(page(["9", "42.5"]), "44", "US M 9")).toBeNull();
  });

  it("never gives a size the price of its neighbour when its own is not on the page (2026-12-30)", () => {
    const page = (list: Array<[string, string | null]>) => list.map(([title, us]) => ({ title, sku: null, usSize: { value: us } }));
    const pick = (v: ReturnType<typeof page>, eu: string | null, us: string) => pickShopifyVariantBySize(v, eu, us)?.title ?? null;
    // Thirds: 18 of 1,000 sizes carried two StockX sizes this way.
    expect(pick(page([["42", "8.5"], ["43 1/3", "9.5"]]), "42 2/3", "US M 9")).toBeNull();
    expect(pick(page([["40 2/3", "7.5"]]), "40", "US M 7")).toBeNull();
    // Our women's pages carry the men's US number: US W 8 is a 40, not the 41 1/3.
    expect(pick(page([["41 1/3", "8"], ["40 2/3", "7.5"]]), "40", "US W 8")).toBeNull();
    expect(pick(page([["41", "8"]]), "41N", "US M 8N")).toBeNull();
    expect(pick(page([["PSA 10", "PSA 10"]]), null, "US BGS 10")).toBeNull();
    expect(pick(page([["10", "10"]]), null, "US W 10")).toBe("10");
    expect(pick(page([["43", "10"]]), null, "US W 10")).toBeNull();
    // Ewing: StockX repeats the US size as EU.
    expect(pick(page([["43", "10"], ["44", "11"]]), "10", "US M 10")).toBe("43");
  });

  it("reads every writing of the same size", () => {
    expect(["EU 42 2/3", "42,67", "42.7", "42⅔", "42.66"].map(sizeLabelKey)).toEqual(Array(5).fill("42.67"));
    expect(["42 1/3", "42.3", "42.33"].map(sizeLabelKey)).toEqual(Array(3).fill("42.33"));
    expect(["US M 9.0", "42 1/2", "42.50", "42.75", "43-44"].map(sizeLabelKey)).toEqual(["9", "42.5", "42.5", "42.75", "43-44"]);
  });

  it("lets a barcode speak only when the names do not say two sizes", () => {
    expect(sizesContradict(stockxSizeName({ sizeEu: "48", sizeUs: "US M 13" }), "47 1/3")).toBe(true);
    expect(sizesContradict("EU 42 2/3", "42.7")).toBe(false);
    expect(sizesContradict("US L", "M")).toBe(true);
    // A UK or US number against an EU title says nothing.
    expect(sizesContradict(stockxSizeName({ sizeRaw: "10.5" }), "44.5")).toBe(false);
    expect(sizesContradict(null, "42")).toBe(false);
  });
});
