import { describe, expect, it } from "vitest";
import { normStockGtin, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";

describe("owned stock gate", () => {
  it("matches GTIN with or without leading zeros, and SKU", () => {
    const index = { gtins: new Set(["887791761569"]), skus: new Set(["nhk63-058"]) };
    expect(normStockGtin("0887791761569")).toBe("887791761569");
    expect(ownedStockBlocks(index, { gtin: "0887791761569" })).toBe(true);
    expect(ownedStockBlocks(index, { sku: "NHK63-058" })).toBe(true);
    expect(ownedStockBlocks(index, { gtin: "198445228827", sku: "other" })).toBe(false);
  });
});
