import { describe, expect, it } from "vitest";
import {
  isPlaceholderKickdbOneSize,
  pickShopifyVariantBySize,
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
});
