import { describe, expect, it } from "vitest";
import { classifyResult } from "@/lib/stockxBuyer/policy";
import { pairsHoldingShopify } from "@/lib/stockxBuyer/queueFairness";
import { failureClass } from "@/lib/stockxBuyer/attemptCap";
import { reviewPush } from "@/lib/stockxBuyer/slaAlert";
import { isBrowserClosedError } from "@/lib/stockxAutoCheckout/shopifyBatchBuy";

describe("classifyResult — 15.12 fixes", () => {
  it("A3: duplicate check that could not run retries, never review", () => {
    const o = classifyResult({ kind: "needs_human", reason: "prebuy_dedupe", detail: "SKIP_REASON: prebuy check failed (fail closed): No StockX account tokens — cannot run STX prebuy dedupe" });
    expect(o).toMatchObject({ kind: "retry", reason: "prebuy_unavailable" });
    expect(failureClass("prebuy_unavailable", null)).toBe("prebuy_unavailable");
  });

  it("A3: a real unlinked StockX hit still goes to review", () => {
    const o = classifyResult({ kind: "needs_human", reason: "prebuy_dedupe", detail: "SKIP_REASON: ambiguous unlinked STX x2: 03-A,03-B" });
    expect(o).toMatchObject({ kind: "verdict", status: "needs_review" });
  });

  it("A6: order with no open line for this item is done", () => {
    expect(classifyResult({ kind: "needs_human", reason: "setup", detail: "Shopify order #8091: no open line" }).kind).toBe("done");
    expect(classifyResult({ kind: "needs_human", reason: "setup", detail: "Shopify order #8091 line 39465832579458: no open line" }).kind).toBe("done");
  });

  it("A6: order not found (search lag) keeps retrying", () => {
    expect(classifyResult({ kind: "needs_human", reason: "setup", detail: "Shopify order #8300 not found or empty" }).kind).toBe("retry");
  });

  it("A5: Chrome closed before the click retries soon", () => {
    const o = classifyResult({ kind: "needs_human", reason: "bot_fail", detail: "page.goto: Target page, context or browser has been closed" });
    expect(o).toMatchObject({ kind: "retry", reason: "browser_closed" });
    expect(isBrowserClosedError(new Error("locator.click: Target page, context or browser has been closed"))).toBe(true);
    expect(isBrowserClosedError(new Error("Timeout 30000ms exceeded"))).toBe(false);
  });
});

describe("pairsHoldingShopify (A9)", () => {
  const NOW = Date.parse("2026-12-15T00:00:00Z");
  const pairs = [{ k: "old-refused" }, { k: "old-open" }, { k: "refused-long-ago" }];
  const states: Record<string, { status: string; at: number }> = {
    "old-refused": { status: "too_expensive", at: NOW - 4 * 3600_000 },
    "refused-long-ago": { status: "no_sellers", at: NOW - 30 * 3600_000 },
  };
  it("a pair refused in the last 24 h does not hold standard Shopify lines", () => {
    expect(pairsHoldingShopify(pairs, (p) => states[p.k], NOW).map((p) => p.k)).toEqual(["old-open", "refused-long-ago"]);
  });
});

describe("reviewPush (A10)", () => {
  it("reason in words", () => {
    const p = reviewPush({ orderRef: "#8063", title: "Nike Dunk", express: true, reason: "prebuy_dedupe", detail: null });
    expect(p.title).toBe("En revue #8063 (express)");
    expect(p.message).toContain("vérifier avant de racheter");
  });
});
