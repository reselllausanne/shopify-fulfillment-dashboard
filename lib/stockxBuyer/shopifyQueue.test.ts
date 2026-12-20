import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { EMPTY_LINES_TTL_MS, EMPTY_LINES_YOUNG_TTL_MS, YOUNG_ORDER_MS, parseLineItemsResponse, cacheEntryFresh, isCancelledStatus, normName, orderIsBuyable, rebuySizeEU, skuCandidates } from "@/lib/stockxBuyer/shopifyQueue";

describe("skuCandidates", () => {
  it("tries the full colour-coded style id first, then shorter prefixes", () => {
    expect(skuCandidates("DM1275-250")).toEqual(["DM1275-250", "DM1275"]);
    expect(skuCandidates("HQ2592-005-44")).toEqual(["HQ2592-005-44", "HQ2592-005", "HQ2592"]);
  });
  it("strips letter and numeric size suffixes", () => {
    expect(skuCandidates("HF6248-002-43")[1]).toBe("HF6248-002");
    expect(skuCandidates("ABC123-001-XL")[1]).toBe("ABC123-001");
  });
  it("empty in, empty out", () => {
    expect(skuCandidates("  ")).toEqual([]);
  });
});

describe("orderIsBuyable", () => {
  it("rejects refunded, zero and fully refunded orders", () => {
    expect(orderIsBuyable({ financialStatus: "REFUNDED", netSalesChf: 0, totalSalesChf: 100 })).toBe(false);
    expect(orderIsBuyable({ financialStatus: "PAID", netSalesChf: 0, totalSalesChf: 100 })).toBe(false);
    expect(orderIsBuyable({ financialStatus: "PAID", netSalesChf: 100, totalSalesChf: 100, refundedAmountChf: 100 })).toBe(false);
  });
  it("accepts paid and partially refunded orders", () => {
    expect(orderIsBuyable({ financialStatus: "PAID", netSalesChf: 100, totalSalesChf: 100 })).toBe(true);
    expect(orderIsBuyable({ financialStatus: "PARTIALLY_REFUNDED", netSalesChf: 80, totalSalesChf: 100, refundedAmountChf: 20 })).toBe(true);
  });
});

describe("normName", () => {
  it("adds the hash", () => {
    expect(normName("7661")).toBe("#7661");
    expect(normName("#7661")).toBe("#7661");
  });
});

describe("cacheEntryFresh", () => {
  const line = { lineItemId: "1", title: "t", sku: "s", sizeEU: "42", express: false, skip: false, saleChf: 1 };
  it("non-empty cache never expires (lines do not change after the sale)", () => {
    expect(cacheEntryFresh({ at: 0, lines: [line] }, 10 * EMPTY_LINES_TTL_MS)).toBe(true);
  });
  it("empty cache expires so fulfilled orders are not re-fetched every cycle but not forgotten", () => {
    expect(cacheEntryFresh({ at: 0, lines: [] }, 1000)).toBe(true);
    expect(cacheEntryFresh({ at: 0, lines: [] }, EMPTY_LINES_TTL_MS + 1)).toBe(false);
    expect(cacheEntryFresh(undefined, 0)).toBe(false);
  });
});

describe("cacheEntryFresh, young orders", () => {
  it("a fresh order that read empty is re-checked within minutes, not 6 h", () => {
    const now = 1_000_000_000_000;
    const created = now - 3600_000; // 1 h old
    const hit = { at: now - EMPTY_LINES_YOUNG_TTL_MS - 1, lines: [] };
    expect(cacheEntryFresh(hit, now, created)).toBe(false);
    expect(cacheEntryFresh({ at: now - 60_000, lines: [] }, now, created)).toBe(true);
  });
  it("an old order that read empty keeps the 6 h TTL", () => {
    const now = 1_000_000_000_000;
    const created = now - YOUNG_ORDER_MS - 1;
    expect(cacheEntryFresh({ at: now - EMPTY_LINES_YOUNG_TTL_MS - 1, lines: [] }, now, created)).toBe(true);
  });
});

describe("parseLineItemsResponse", () => {
  it("returns lines, including a genuinely empty list", () => {
    expect(parseLineItemsResponse(true, { lineItems: [] })).toEqual([]);
    expect(parseLineItemsResponse(true, { lineItems: [{ lineItemId: "1" }] })).toHaveLength(1);
  });
  it("throws on API error so an error is never cached as 'no lines'", () => {
    expect(() => parseLineItemsResponse(false, { error: "Shopify GraphQL errors" })).toThrow();
    expect(() => parseLineItemsResponse(true, { error: "boom" })).toThrow();
    expect(() => parseLineItemsResponse(true, null)).toThrow();
    expect(() => parseLineItemsResponse(true, {})).toThrow();
  });
});

describe("isCancelledStatus", () => {
  it("cancelled and refunded StockX orders belong to the rebuy sweep", () => {
    expect(isCancelledStatus("CANCELLED")).toBe(true);
    expect(isCancelledStatus("Order Refunded")).toBe(true);
    expect(isCancelledStatus("SHIPPED")).toBe(false);
    expect(isCancelledStatus(null)).toBe(false);
  });
});

describe("skuStyleParts (compound KickDB style ids)", () => {
  it("splits a slash-joined SKU and strips the size suffix", async () => {
    const { skuStyleParts } = await import("./shopifyQueue");
    expect(skuStyleParts("553770 WHGP7 9061 / 553770 WIEF1 9061-38")).toEqual(["553770 WHGP7 9061", "553770 WIEF1 9061"]);
  });
  it("ignores fragments too short to be a style id", async () => {
    const { skuStyleParts } = await import("./shopifyQueue");
    expect(skuStyleParts("AB-38")).toEqual([]);
  });
});

describe("rebuySizeEU", () => {
  it("keeps the Shopify size", () => {
    expect(rebuySizeEU({ shopifySizeEU: "EU 42.5", stockxSizeEU: "EU 43", shopifySku: "X-43" })).toBe("42.5");
  });
  it("falls back to the StockX size when Shopify has none (#7505)", () => {
    expect(rebuySizeEU({ shopifySizeEU: null, stockxSizeEU: "EU 45 1/3", shopifySku: "IE7165-45 1/3" })).toBe("45 1/3");
  });
  it("falls back to the SKU tail", () => {
    expect(rebuySizeEU({ shopifySizeEU: null, stockxSizeEU: null, shopifySku: "IE7165-44,5" })).toBe("44.5");
    expect(rebuySizeEU({ shopifySizeEU: null, stockxSizeEU: null, shopifySku: "IE7165" })).toBe("");
  });
});
