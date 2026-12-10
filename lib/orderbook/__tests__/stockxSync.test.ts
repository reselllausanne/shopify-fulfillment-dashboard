import { describe, expect, it } from "vitest";
import { normalizeOrderNumber, wordFor } from "../stockxSync";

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
});
