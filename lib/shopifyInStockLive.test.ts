import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));

import { parseLiveOrderNode, resolveInStockShopifyLine, toOrderGid } from "./shopifyInStockLive";

describe("parseLiveOrderNode", () => {
  it("keeps per-line unfulfilled qty so a 2-product order shows only the open pair", () => {
    const live = parseLiveOrderNode({
      id: "gid://shopify/Order/1",
      cancelledAt: null,
      shippingLines: { nodes: [{ title: "Standard", isRemoved: false }] },
      lineItems: {
        nodes: [
          { id: "L1", unfulfilledQuantity: 0 },
          { id: "L2", unfulfilledQuantity: 1 },
        ],
      },
    });
    expect(live.cancelled).toBe(false);
    expect(live.lines.get("L1")?.unfulfilledQuantity).toBe(0);
    expect(live.lines.get("L2")?.unfulfilledQuantity).toBe(1);
    expect(live.lines.get("L2")?.express).toBe(false);
  });

  it("detects Express from the line _delivery attribute or shipping title", () => {
    const live = parseLiveOrderNode({
      shippingLines: { nodes: [{ title: "Livraison", isRemoved: false }] },
      lineItems: {
        nodes: [
          { id: "L1", unfulfilledQuantity: 1, customAttributes: [{ key: "_delivery", value: "express" }] },
          { id: "L2", unfulfilledQuantity: 1, lineItemGroup: { customAttributes: [{ key: "_delivery", value: "standard" }] } },
        ],
      },
    });
    expect(live.lines.get("L1")?.express).toBe(true);
    expect(live.lines.get("L2")?.express).toBe(false);
    const byTitle = parseLiveOrderNode({
      shippingLines: { nodes: [{ title: "Express A-Post", isRemoved: false }] },
      lineItems: { nodes: [{ id: "L3", unfulfilledQuantity: 1 }] },
    });
    expect(byTitle.lines.get("L3")?.express).toBe(true);
  });

  it("flags cancelled orders", () => {
    expect(parseLiveOrderNode({ cancelledAt: "2026-11-30T10:00:00Z" }).cancelled).toBe(true);
  });

  it("toOrderGid wraps numeric ids", () => {
    expect(toOrderGid("123")).toBe("gid://shopify/Order/123");
    expect(toOrderGid("gid://shopify/Order/9")).toBe("gid://shopify/Order/9");
  });
});

describe("resolveInStockShopifyLine", () => {
  it("removes a fully fulfilled order even when its line is not in the live payload", () => {
    const live = parseLiveOrderNode({ displayFulfillmentStatus: "FULFILLED" });
    expect(resolveInStockShopifyLine(live, "11").remaining).toBe(0);
  });

  it("removes the shipped line from a partial order and preserves remaining quantities", () => {
    const live = parseLiveOrderNode({
      displayFulfillmentStatus: "PARTIALLY_FULFILLED",
      lineItems: {
        nodes: [
          { id: "gid://shopify/LineItem/11", unfulfilledQuantity: 0 },
          { id: "gid://shopify/LineItem/22", unfulfilledQuantity: 2 },
        ],
      },
    });
    expect(resolveInStockShopifyLine(live, "11").remaining).toBe(0);
    expect(resolveInStockShopifyLine(live, "22").remaining).toBe(2);
  });

  it("distinguishes a removed line from a missing Shopify page or unknown quantity", () => {
    const live = parseLiveOrderNode({
      lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: "11", unfulfilledQuantity: null }] },
    });
    expect(resolveInStockShopifyLine(live, "11").remaining).toBeNull();
    expect(resolveInStockShopifyLine(live, "22").remaining).toBe(0);
    expect(resolveInStockShopifyLine({ ...live, allLinesLoaded: false }, "22").remaining).toBeNull();
    expect(resolveInStockShopifyLine(undefined, "22").remaining).toBeNull();
  });
});
