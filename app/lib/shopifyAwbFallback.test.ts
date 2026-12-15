import { describe, expect, it } from "vitest";
import {
  resolveShopifyAwbFallbackMatch,
  type OpenShopifyLineCandidate,
  type StockxOrderNumberOwnership,
} from "@/app/lib/shopifyAwbFallback";

const pkg = {
  awb: "1ZTEST",
  sku: "DJ5718-001",
  sizeEU: "42",
  productName: "Nike",
  purchaseDate: "2026-09-12T15:00:00.000Z",
};

describe("shopifyAwbFallback", () => {
  it("returns none when no open lines", () => {
    expect(resolveShopifyAwbFallbackMatch(pkg, []).status).toBe("none");
  });

  it("exact match on sku+size+causal", () => {
    const result = resolveShopifyAwbFallbackMatch(pkg, [
      {
        shopifyOrderId: "o1",
        shopifyOrderName: "#1001",
        shopifyLineItemId: "li1",
        shopifySku: "DJ5718-001",
        shopifySizeEU: "42",
        shopifyProductTitle: "Nike",
        shopifyCreatedAt: "2026-09-12T10:00:00.000Z",
        remainingQuantity: 1,
      },
    ]);
    expect(result.status).toBe("exact");
  });

  it("rejects when StockX buy is before customer order", () => {
    const result = resolveShopifyAwbFallbackMatch(pkg, [
      {
        shopifyOrderId: "o1",
        shopifyOrderName: "#1001",
        shopifyLineItemId: "li1",
        shopifySku: "DJ5718-001",
        shopifySizeEU: "42",
        shopifyProductTitle: "Nike",
        shopifyCreatedAt: "2026-09-13T10:00:00.000Z",
        remainingQuantity: 1,
      },
    ]);
    expect(result.status).toBe("none");
  });

  it("ambiguous when two exact open lines", () => {
    const result = resolveShopifyAwbFallbackMatch(pkg, [
      {
        shopifyOrderId: "o1",
        shopifyOrderName: "#1001",
        shopifyLineItemId: "li1",
        shopifySku: "DJ5718-001",
        shopifySizeEU: "42",
        shopifyProductTitle: "Nike",
        shopifyCreatedAt: "2026-09-12T10:00:00.000Z",
        remainingQuantity: 1,
      },
      {
        shopifyOrderId: "o2",
        shopifyOrderName: "#1002",
        shopifyLineItemId: "li2",
        shopifySku: "dj5718-001",
        shopifySizeEU: "EU 42",
        shopifyProductTitle: "Nike",
        shopifyCreatedAt: "2026-09-11T10:00:00.000Z",
        remainingQuantity: 1,
      },
    ]);
    expect(result.status).toBe("ambiguous");
  });
});

describe("shopifyAwbFallback — StockX order number first, never overwrite another link", () => {
  const line = (over: Partial<OpenShopifyLineCandidate> = {}): OpenShopifyLineCandidate => ({
    shopifyOrderId: "o1",
    shopifyOrderName: "#1001",
    shopifyLineItemId: "li1",
    shopifySku: "DJ5718-001",
    shopifySizeEU: "42",
    shopifyProductTitle: "Nike",
    shopifyCreatedAt: "2026-09-12T10:00:00.000Z",
    remainingQuantity: 1,
    ...over,
  });
  const none: StockxOrderNumberOwnership = { shopifyLineItemIds: [], galaxus: false, decathlon: false };
  const pkgWithNumber = { ...pkg, stockxOrderNumber: "03-PKG00001" };

  it("number owned by a Shopify OrderMatch: picks that line, even if another line matches SKU+size better", () => {
    const owned = line({ shopifyLineItemId: "li-owned", shopifySku: "DJ5718-001", linkedStockxOrderNumber: "03-PKG00001" });
    const lookalike = line({ shopifyLineItemId: "li-other", shopifyCreatedAt: "2026-09-11T10:00:00.000Z" });
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [lookalike, owned], {
      ...none,
      shopifyLineItemIds: ["li-owned"],
    });
    expect(result.status).toBe("exact");
    if (result.status === "exact") {
      expect(result.candidate.shopifyLineItemId).toBe("li-owned");
      expect(result.reason).toBe("stockx_order_number_shopify");
    }
  });

  it("number owned by a Shopify line that is not open: none, no SKU+size fallback", () => {
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [line()], {
      ...none,
      shopifyLineItemIds: ["li-closed"],
    });
    expect(result.status).toBe("none");
    expect(result.status === "none" && result.reason).toBe("stockx_order_number_line_not_open");
  });

  it("number claimed by Galaxus: none, never falls back to SKU+size", () => {
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [line()], { ...none, galaxus: true });
    expect(result).toEqual({ status: "none", reason: "stockx_order_number_claimed_galaxus" });
  });

  it("number claimed by Decathlon: none", () => {
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [line()], { ...none, decathlon: true });
    expect(result).toEqual({ status: "none", reason: "stockx_order_number_claimed_decathlon" });
  });

  it("number unknown to all three tables: falls back to SKU+size", () => {
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [line()], none);
    expect(result.status).toBe("exact");
    if (result.status === "exact") expect(result.reason).toBe("exact_sku_size_causal");
  });

  it("never overwrites a line already linked to a different StockX order", () => {
    const linked = line({ linkedStockxOrderNumber: "03-OTHER999" });
    expect(resolveShopifyAwbFallbackMatch(pkgWithNumber, [linked], none).status).toBe("none");
    // legacy call without ownership is guarded the same way
    expect(resolveShopifyAwbFallbackMatch(pkgWithNumber, [linked]).status).toBe("none");
  });

  it("package without order number cannot prove it is the linked order: linked line refused", () => {
    const linked = line({ linkedStockxOrderNumber: "03-OTHER999" });
    expect(resolveShopifyAwbFallbackMatch(pkg, [linked]).status).toBe("none");
  });

  it("line linked to the package's own order number is allowed (case-insensitive)", () => {
    const own = line({ linkedStockxOrderNumber: "03-pkg00001" });
    expect(resolveShopifyAwbFallbackMatch(pkgWithNumber, [own], none).status).toBe("exact");
  });

  it("synthetic / empty OrderMatch refs do not count as a StockX link", () => {
    expect(
      resolveShopifyAwbFallbackMatch(pkgWithNumber, [line({ linkedStockxOrderNumber: "LOCAL-42" })], none).status
    ).toBe("exact");
    expect(
      resolveShopifyAwbFallbackMatch(pkgWithNumber, [line({ linkedStockxOrderNumber: "" })], none).status
    ).toBe("exact");
  });

  it("two lines on the same owned number: ambiguous (FIFO), operator confirms", () => {
    const a = line({ shopifyLineItemId: "a", shopifyCreatedAt: "2026-09-12T10:00:00.000Z" });
    const b = line({ shopifyLineItemId: "b", shopifyCreatedAt: "2026-09-11T10:00:00.000Z" });
    const result = resolveShopifyAwbFallbackMatch(pkgWithNumber, [a, b], {
      ...none,
      shopifyLineItemIds: ["a", "b"],
    });
    expect(result.status).toBe("ambiguous");
    if (result.status === "ambiguous") expect(result.candidates.map((c) => c.shopifyLineItemId)).toEqual(["b", "a"]);
  });
});
