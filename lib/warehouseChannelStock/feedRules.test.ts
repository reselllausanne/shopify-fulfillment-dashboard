import { describe, expect, it } from "vitest";

describe("assortmentBlockWithWarehouse (2026-12-17)", () => {
  it("lifts the price caps for a barcode we hold, keeps every other reason", async () => {
    const { assortmentBlockWithWarehouse } = await import("./feedRules");
    const held = { qty: 1, bussignyQty: 1, warehouseQty: 1 } as any;
    expect(assortmentBlockWithWarehouse("price_outlier", held)).toBeNull();
    expect(assortmentBlockWithWarehouse("shoe_over_cap", held)).toBeNull();
    expect(assortmentBlockWithWarehouse("food", held)).toBe("food");
    expect(assortmentBlockWithWarehouse("price_outlier", { qty: 3, bussignyQty: 0 } as any)).toBe("price_outlier");
    expect(assortmentBlockWithWarehouse("price_outlier", undefined)).toBe("price_outlier");
    expect(assortmentBlockWithWarehouse(null, held)).toBeNull();
  });
});
