import { beforeEach, describe, expect, it, vi } from "vitest";

const { findVariantBySku, getShopifyVariantDetail } = vi.hoisted(() => ({ findVariantBySku: vi.fn(), getShopifyVariantDetail: vi.fn() }));
vi.mock("@/shopify/catalog/graphql", () => ({ findVariantBySku }));
vi.mock("@/shopify/restock/shopifyRestockInventory", () => ({ getShopifyVariantDetail }));

import { resolveReturnPairs, styleCodeFromSku } from "../returnPairs";

beforeEach(() => vi.clearAllMocks());

describe("styleCodeFromSku", () => {
  it("drops the size suffix", () => {
    expect(styleCodeFromSku("DM0032-106-42.5", "42.5")).toBe("DM0032-106");
    expect(styleCodeFromSku("DM0032-106-42.5", "EU 42.5")).toBe("DM0032-106");
    expect(styleCodeFromSku("ABC", "42")).toBeNull();
    expect(styleCodeFromSku(null, "42")).toBeNull();
  });
});

describe("resolveReturnPairs", () => {
  it("gives one pair per unit with the Shopify barcode, name and size", async () => {
    findVariantBySku.mockResolvedValue({ variantId: "v1", productId: "p1", inventoryItemId: null });
    getShopifyVariantDetail.mockResolvedValue({ barcode: "0198480902461", productTitle: "Nike Air Max Plus", variantTitle: "42.5" });
    const pairs = await resolveReturnPairs([{ sku: "DM0032-106-42.5", quantity: 2, title: "old" }]);
    expect(pairs.map((p) => p.key)).toEqual(["0:0", "0:1"]);
    expect(pairs[0]).toMatchObject({ gtin: "0198480902461", name: "Nike Air Max Plus", sizeLabel: "42.5", styleCode: "DM0032-106", problem: null });
  });

  it("flags a line it cannot take in automatically", async () => {
    findVariantBySku.mockResolvedValue(null);
    const pairs = await resolveReturnPairs([{ sku: "GONE-42", quantity: 1, title: "Gone" }, { quantity: 1, title: "No sku" }]);
    expect(pairs[0]).toMatchObject({ gtin: null, problem: "Article introuvable sur Shopify", name: "Gone" });
    expect(pairs[1]).toMatchObject({ gtin: null, problem: "Ligne sans SKU" });
  });
});
