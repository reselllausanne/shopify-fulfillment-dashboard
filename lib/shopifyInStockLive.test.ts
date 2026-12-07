import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));

import { parseLiveOrderNode, toOrderGid } from "./shopifyInStockLive";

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

describe("fetchShopifyLiveOrderStatuses budget", () => {
  it("stops issuing chunks once the budget is spent and bypasses the serial queue", async () => {
    const { shopifyGraphQL } = await import("@/lib/shopifyAdmin");
    const { fetchShopifyLiveOrderStatuses } = await import("./shopifyInStockLive");
    const mock = shopifyGraphQL as unknown as ReturnType<typeof vi.fn>;
    mock.mockReset();
    let clock = 0;
    mock.mockImplementation(async (_q: string, vars: { ids: string[] }) => {
      clock += 5_000; // each chunk "takes" 5 s
      return { data: { nodes: vars.ids.map((id) => ({ id, cancelledAt: null, lineItems: { nodes: [] } })) } };
    });
    const ids = Array.from({ length: 30 }, (_, i) => String(i + 1));
    const out = await fetchShopifyLiveOrderStatuses(ids, { budgetMs: 8_000, chunkSize: 10, now: () => clock });
    // chunk 1 at t=0 → ok (t=5s), chunk 2 at t=5s → ok (t=10s), chunk 3 skipped (over budget)
    expect(mock).toHaveBeenCalledTimes(2);
    expect(out.size).toBe(20);
    expect(mock.mock.calls[0][2]).toMatchObject({ bypassQueue: true, maxAttempts: 2 });
  });

  it("returns what it has when a chunk hangs past the budget", async () => {
    const { shopifyGraphQL } = await import("@/lib/shopifyAdmin");
    const { fetchShopifyLiveOrderStatuses } = await import("./shopifyInStockLive");
    const mock = shopifyGraphQL as unknown as ReturnType<typeof vi.fn>;
    mock.mockReset();
    mock.mockImplementation(() => new Promise(() => {})); // never resolves (throttled bucket)
    const out = await fetchShopifyLiveOrderStatuses(["1", "2"], { budgetMs: 30 });
    expect(out.size).toBe(0);
  });
});
