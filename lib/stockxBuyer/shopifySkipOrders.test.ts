import { describe, expect, it } from "vitest";
import { shopifySkipOrders } from "./shopifyQueue";

describe("shopifySkipOrders", () => {
  it("parses and normalizes order names", () => {
    const s = shopifySkipOrders({ STOCKX_BUYER_SHOPIFY_SKIP_ORDERS: "#7780, 7821" } as any);
    expect(s.has("#7780")).toBe(true);
    expect(s.has("#7821")).toBe(true);
  });
  it("empty by default", () => {
    expect(shopifySkipOrders({} as any).size).toBe(0);
  });
});
