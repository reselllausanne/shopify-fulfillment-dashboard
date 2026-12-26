import { beforeEach, describe, expect, it, vi } from "vitest";

const { searchProductVariants, getShopifyVariantDetail } = vi.hoisted(() => ({ searchProductVariants: vi.fn(), getShopifyVariantDetail: vi.fn() }));
vi.mock("@/shopify/catalog/graphql", () => ({ searchProductVariants, findVariantBySku: vi.fn() }));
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
    searchProductVariants.mockResolvedValue([{ variantId: "v1", productId: "p1", inventoryItemId: null, sku: "DM0032-106-42.5" }]);
    getShopifyVariantDetail.mockResolvedValue({ barcode: "0198480902461", productTitle: "Nike Air Max Plus", variantTitle: "42.5" });
    const pairs = await resolveReturnPairs([{ sku: "DM0032-106-42.5", quantity: 2, title: "old" }]);
    expect(pairs.map((p) => p.key)).toEqual(["0:0", "0:1"]);
    expect(pairs[0]).toMatchObject({ gtin: "0198480902461", name: "Nike Air Max Plus", sizeLabel: "42.5", styleCode: "DM0032-106", problem: null });
  });

  it("flags a line it cannot take in automatically", async () => {
    searchProductVariants.mockResolvedValue([]);
    const pairs = await resolveReturnPairs([{ sku: "GONE-42", quantity: 1, title: "Gone" }, { quantity: 1, title: "No sku" }]);
    expect(pairs[0]).toMatchObject({ gtin: null, problem: "Article introuvable sur Shopify", name: "Gone" });
    expect(pairs[1]).toMatchObject({ gtin: null, problem: "Ligne sans SKU" });
  });

  describe("one SKU on every size (#7822: a 43 taken in as a 36)", () => {
    const sizes: Record<string, string> = { "36": "4573578117792", "43": "4580577560696", "44": "110208492054" };
    beforeEach(() => {
      searchProductVariants.mockResolvedValue(Object.keys(sizes).map((s) => ({ variantId: s, productId: "p1", inventoryItemId: null, sku: "A01FW702-BLK" })));
      getShopifyVariantDetail.mockImplementation(async (id: string) => ({ barcode: sizes[id], productTitle: "Mihara", variantTitle: id }));
    });

    it("takes the size of the returned line", async () => {
      const [pair] = await resolveReturnPairs([{ sku: "A01FW702-BLK", quantity: 1, variantTitle: "EU 43" }]);
      expect(pair).toMatchObject({ gtin: "4580577560696", sizeLabel: "43", problem: null });
    });

    it("never guesses: unknown or absent size goes to the box scan", async () => {
      const pairs = await resolveReturnPairs([{ sku: "A01FW702-BLK", variantTitle: "41" }, { sku: "A01FW702-BLK" }]);
      expect(pairs.map((p) => p.gtin)).toEqual([null, null]);
      expect(pairs[0]).toMatchObject({ sizeLabel: "41" });
      expect(pairs[0].problem).toContain("41");
    });
  });

  it("refuses a single variant of another size, accepts another spelling of one size", async () => {
    searchProductVariants.mockResolvedValue([{ variantId: "v", productId: "p", inventoryItemId: null, sku: "X" }]);
    getShopifyVariantDetail.mockResolvedValue({ barcode: "4573578117792", productTitle: "X", variantTitle: "36" });
    expect((await resolveReturnPairs([{ sku: "X", variantTitle: "43" }]))[0].gtin).toBeNull();
    getShopifyVariantDetail.mockResolvedValue({ barcode: "4573578117792", productTitle: "X", variantTitle: "One Size" });
    expect((await resolveReturnPairs([{ sku: "X", variantTitle: "OS" }]))[0].gtin).toBe("4573578117792");
  });
});
