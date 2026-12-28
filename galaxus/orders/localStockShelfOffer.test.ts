import { describe, expect, it } from "vitest";
import { warehouseServedLineIds } from "@/galaxus/orders/localStockMatch";

const shelf = new Set(["5706569337049"]);

describe("warehouseServedLineIds", () => {
  it("a WHS_ offer is always served from the shelf, shop page or not", () => {
    const ids = warehouseServedLineIds([{ id: "a", gtin: "4036442010693", supplierPid: "WHS_4036442010693" }], new Set());
    expect([...ids]).toEqual(["a"]);
  });
  it("an old WEL/REI record only when the shelf has the article", () => {
    const lines = [
      { id: "a", gtin: "05706569337049", providerKey: "WEL_5706569337049" },
      { id: "b", gtin: "4006381333931", providerKey: "REI_4006381333931" },
    ];
    expect([...warehouseServedLineIds(lines, shelf)]).toEqual(["a"]);
  });
  it("StockX and depositor lines keep their own rules", () => {
    const lines = [
      { id: "a", gtin: "5706569337049", providerKey: "STX_5706569337049" },
      { id: "b", gtin: "5706569337049", providerKey: "NER_5706569337049" },
    ];
    expect(warehouseServedLineIds(lines, shelf).size).toBe(0);
  });
});
