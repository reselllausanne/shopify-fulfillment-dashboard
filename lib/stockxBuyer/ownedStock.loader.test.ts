import { describe, expect, it, vi } from "vitest";

const queries: string[] = [];

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('"ShopifyVariantLocationStock"')) return [{ gtin: "0887791761569", sku: "NHK63-058" }];
      if (sql.includes('"LocalStockLot"')) return [{ gtin: "198445228827", sku: null }];
      if (sql.includes('"AubonneStoreStock"')) return [{ gtin: "00198967960793" }];
      return [];
    }),
  },
}));

vi.mock("@/lib/warehouseChannelStock/owned", () => ({ loadWarehouseOwnedGtinKeys: async () => [] }));

import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";

describe("loadOwnedStockIndex", () => {
  it("holds warehouse and local lots, never the Aubonne Nike store shelf", async () => {
    const index = await loadOwnedStockIndex();
    expect(queries.some((q) => q.includes('"AubonneStoreStock"'))).toBe(false);
    expect(ownedStockBlocks(index, { gtin: "887791761569" })).toBe(true);
    expect(ownedStockBlocks(index, { sku: "nhk63-058" })).toBe(true);
    expect(ownedStockBlocks(index, { gtin: "198445228827" })).toBe(true);
    // Galaxus 215065300 (Jordan 3 Laser 45): MEDIUM at Aubonne, not ours -> StockX may buy it.
    expect(ownedStockBlocks(index, { gtin: "198967960793" })).toBe(false);
  });
});
