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

describe("our pair on another supplier's row (2026-12-23)", () => {
  it("lifts the blocks it names, only with a pair behind the row; the row's own offer then never keeps it", async () => {
    const { assortmentBlockWithWarehouse, ownOfferBlockedForWarehouse } = await import("./feedRules");
    const held = { qty: 1, bussignyQty: 1, warehouseQty: 1, warehousePriceChf: 30 } as any;
    const lifts = (r: string) => r === "supplier_disabled";
    expect(assortmentBlockWithWarehouse("supplier_disabled", held, lifts)).toBeNull();
    expect(assortmentBlockWithWarehouse("supplier_disabled", undefined, lifts)).toBe("supplier_disabled");
    expect(assortmentBlockWithWarehouse("food", held, lifts)).toBe("food");
    expect(assortmentBlockWithWarehouse("supplier_disabled", held)).toBe("supplier_disabled");
    expect(ownOfferBlockedForWarehouse("supplier_disabled", null)).toBe(true);
    expect(ownOfferBlockedForWarehouse("price_outlier", null)).toBe(false);
    expect(ownOfferBlockedForWarehouse(null, null)).toBe(false);
    expect(ownOfferBlockedForWarehouse("food", "food")).toBe(false);
  });
});

