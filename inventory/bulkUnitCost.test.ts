import { describe, expect, it } from "vitest";
import {
  completeLineCostWithBulk,
  galaxusLineBulkUnitCostChf,
  resolveBulkUnitCost,
} from "@/inventory/bulkUnitCost";
import { isInStockFixedPriceProduct } from "@/shopify/inventory/inStockFixedPrice";

const cost = (title: string, extra = {}) =>
  resolveBulkUnitCost({ title, soldAt: "2026-12-10", deliveryType: "warehouse_delivery", ...extra })?.costChf ?? null;

describe("resolveBulkUnitCost", () => {
  it("gives the owner's all-in unit costs", () => {
    expect(cost("UGG Lowmel Chestnut (Women's) (38)")).toBe(100);
    expect(cost("UGG Classic Ultra Mini Boot Chestnut (Women's) (38)")).toBe(90);
    expect(cost("Ugg Classic Ultra Mini Platform (38)")).toBe(90);
    expect(cost("UGG Classic Mini II Boot Black (Women's) (38)")).toBe(90);
    expect(cost("", { gtin: "198480965312" })).toBe(69);
    expect(cost("", { gtin: "00887791072221" })).toBe(10);
    expect(cost("Alo Yoga Iconic Shopper Tote Bag Grey Tiedye", { gtin: "884913527317" })).toBe(69);
    expect(cost("Arc'teryx Bird Head", { gtin: "623555527589" })).toBe(40);
    expect(cost("Crocs Lightning McQueen (42)")).toBe(35);
    expect(cost("Crocs Classic Clog Lightning McQueen (45, 46)")).toBe(35);
    expect(cost("Fear of God Essentials Fleece Hoodie (FW24) Black")).toBe(40);
    expect(cost("Supreme Hanes Boxer Briefs (4 Pack) Black")).toBe(20);
  });
  it("leaves out kids sizes, other UGG models, earlier sales and direct delivery", () => {
    expect(cost("UGG Lowmel Chestnut (Kids) (32)")).toBeNull();
    expect(cost("UGG Classic Ultra Mini Boot Chestnut (Toddler)")).toBeNull();
    expect(cost("UGG Tasman Slipper Chestnut")).toBeNull();
    expect(cost("UGG Lowmel Chestnut", { soldAt: "2026-10-31" })).toBeNull();
    expect(cost("UGG Lowmel Chestnut", { soldAt: null })).toBeNull();
    expect(cost("UGG Lowmel Chestnut", { deliveryType: "direct_delivery" })).toBeNull();
    expect(cost("Alo Yoga Tote", { gtin: "884913527317", deliveryType: "direct_delivery" })).toBeNull();
    expect(cost("Alo Yoga Alo Accolade 1/4 Zip Pullover Black (M)", { gtin: "191677498570" })).toBeNull();
  });
  it("does not turn a bulk model into a fixed-price lane (price, stock link, StockX buy)", () => {
    expect(isInStockFixedPriceProduct({ title: "UGG Lowmel Chestnut (Women's)" })).toBe(false);
    expect(isInStockFixedPriceProduct({ gtin: "198480965312" })).toBe(false);
  });
});

describe("completeLineCostWithBulk", () => {
  const run = (recordedCostChf: number | null, units: any[], bulkUnitCostChf: number | null = 100) =>
    completeLineCostWithBulk({ recordedCostChf, units, bulkUnitCostChf });
  it("never changes a recorded cost", () => {
    expect(run(152.3, [{ source: "stockx_linked", stockxAmount: 152.3 }])).toBe(152.3);
    expect(run(80, [{ source: "local_stock", stockxAmount: 80 }])).toBe(80);
    expect(run(75, [{ source: "external_buy", stockxAmount: null }])).toBe(75);
  });
  it("fills our own stock and unlinked units, per unit", () => {
    expect(run(null, [{ source: "local_stock", stockxAmount: 0 }])).toBe(100);
    expect(run(0, [{ source: null }, { source: null }])).toBe(200);
    expect(run(150, [{ source: "stockx_linked", stockxAmount: 150 }, { source: null }])).toBe(250);
  });
  it("leaves a linked buy without amount unknown", () => {
    expect(run(null, [{ source: "stockx_linked", stockxAmount: null }])).toBeNull();
    expect(run(null, [{ source: null }], null)).toBeNull();
  });
});

describe("galaxusLineBulkUnitCostChf", () => {
  const order = { orderDate: "2026-12-10", deliveryType: "warehouse_delivery" };
  it("applies to our offers only, Crocs included", () => {
    const name = { productName: "UGG Lowmel Chestnut" };
    expect(galaxusLineBulkUnitCostChf({ ...name, providerKey: "STX_1" }, order)).toBe(100);
    expect(galaxusLineBulkUnitCostChf({ ...name, providerKey: "NER_1", supplierPid: "NER_1" }, order)).toBeNull();
    expect(
      galaxusLineBulkUnitCostChf({ productName: "Crocs Lightning McQueen", supplierPid: "STX_191448430891" }, order)
    ).toBe(35);
  });
});
