import { describe, expect, it } from "vitest";
import { channelCopyWhere, normalizeOrderNumber, wordFor } from "../stockxSync";

describe("what a StockX buying status means for the parcel to us", () => {
  it("knows delivered, shipped, cancelled and the stages before the parcel leaves StockX", () => {
    expect(wordFor("BUYER_RECEIVED")).toBe("DELIVERED");
    expect(wordFor("AC_SHIPPED")).toBe("SHIPPED");
    expect(wordFor("CANCELLED")).toBe("CANCELLED");
    expect(wordFor("REFUNDED")).toBe("CANCELLED");
    expect(wordFor("", "Order Canceled")).toBe("CANCELLED");
    for (const k of ["ORDER_CREATED", "CREATED", "ORDERED", "SELLER_GENERATED_LABEL", "SELLER_SHIPPED", "SELLER_SHIPPED_DFS", "AC_RECEIVED", "AC_AUTHENTICATION_SUCCESS", "AC_STAGED_TO_SHIP"]) {
      expect(wordFor(k), k).toBe("PENDING");
    }
    expect(wordFor("SOMETHING_NEW")).toBe("UNKNOWN");
    expect(wordFor(null)).toBe("UNKNOWN");
  });
  it("compares order numbers without case or spaces", () => {
    expect(normalizeOrderNumber(" 01-dw3z145pvk ")).toBe("01-DW3Z145PVK");
  });
  it("reads LINKED_ORDER (StockX found a new seller) as still coming, never as a cancel", () => {
    expect(wordFor("LINKED_ORDER", "Order Update")).toBe("PENDING");
  });
});

describe("which channel rows take StockX's word for a purchase", () => {
  const eta = new Date("2026-12-28T12:00:00Z");
  it("leaves only the hand-made rows alone: a LINKED_ORDER row is updated like any other", () => {
    const w = channelCopyWhere("orderMatch", "03-H65XXLTLBG", { statusKey: "SELLER_SHIPPED", etaMax: null }) as any;
    expect(w.NOT.stockxStatus.in).toEqual(["MANUAL", "LOCAL_STOCK"]);
    expect(w.AND).toEqual([{ NOT: { stockxStatus: "SELLER_SHIPPED" } }]);
  });
  it("writes a new date even when the status did not change", () => {
    const w = channelCopyWhere("orderMatch", "03-H65XXLTLBG", { statusKey: "LINKED_ORDER", etaMax: eta }) as any;
    expect(w.OR).toEqual([
      { NOT: { stockxStatus: "LINKED_ORDER" } },
      { stockxLatestEstimatedDelivery: null },
      { NOT: { stockxLatestEstimatedDelivery: eta } },
    ]);
  });
  it("keeps the status-only rule on a table without the latest date column", () => {
    const w = channelCopyWhere("decathlonStockxMatch", "03-X", { statusKey: "LINKED_ORDER", etaMax: eta }) as any;
    expect(w.OR).toBeUndefined();
    expect(w.AND).toEqual([{ NOT: { stockxStatus: "LINKED_ORDER" } }]);
  });
});
