import { describe, expect, it } from "vitest";
import {
  classifyCheckoutResult,
  lockIsLive,
  laneFromOrderNumber,
  missingUnitIndexes,
  shouldRotateSession,
  stateBlocks,
  surplusDecision,
} from "@/lib/stockxAutoCheckout/galaxusNightBuyer";
import { chooseLaneByGalaxusNoLoss, isNoSellersPage, isRegionRefusedDetail, isRegionRefusedPage, REGION_REFUSED_DETAIL } from "@/lib/stockxAutoCheckout/chooseLane";
import { convertEuToUs } from "@/lib/stockxAutoCheckout/sizeUsFallback";

const lane = (label: "EXPRESS" | "STANDARD", totalChf: number) => ({
  label,
  rawLabel: label,
  totalChf,
  eta: null,
});

describe("night buyer lane rule", () => {
  it("Express when no loss", () => {
    const r = chooseLaneByGalaxusNoLoss(186.13, [lane("STANDARD", 152), lane("EXPRESS", 153.1)]);
    expect(r.ok && r.lane.label).toBe("EXPRESS");
  });
  it("Standard when Express loses but Standard loss <= max loss", () => {
    const r = chooseLaneByGalaxusNoLoss(100, [lane("STANDARD", 104), lane("EXPRESS", 120)]);
    expect(r.ok && r.lane.label).toBe("STANDARD");
  });
  it("aborts when both lanes lose more than the max loss (10%)", () => {
    const r = chooseLaneByGalaxusNoLoss(100, [lane("STANDARD", 111), lane("EXPRESS", 120)]);
    expect(r.ok).toBe(false);
  });
  it("accepts Standard at 7% loss (within 10%)", () => {
    const r = chooseLaneByGalaxusNoLoss(100, [lane("STANDARD", 107), lane("EXPRESS", 120)]);
    expect(r.ok && r.lane.label).toBe("STANDARD");
  });
  it("falls back to Express when only Express is within 10% loss", () => {
    const r = chooseLaneByGalaxusNoLoss(100, [lane("STANDARD", 125), lane("EXPRESS", 109)]);
    expect(r.ok && r.lane.label).toBe("EXPRESS");
  });
  it("line cap buys the cheapest lane under the ceiling and ignores the loss", () => {
    const ok = chooseLaneByGalaxusNoLoss(145, [lane("STANDARD", 200), lane("EXPRESS", 218)], {
      maxAllInChf: 260,
      ignoreMargin: true,
    });
    expect(ok.ok && ok.lane.totalChf).toBe(200);
    const over = chooseLaneByGalaxusNoLoss(145, [lane("EXPRESS", 270)], { maxAllInChf: 260, ignoreMargin: true });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.detail).toContain("270");
  });
  it("Standard-only page buys at no loss", () => {
    const r = chooseLaneByGalaxusNoLoss(106.64, [lane("STANDARD", 88.67)]);
    expect(r.ok && r.lane.label).toBe("STANDARD");
  });
});

describe("no-sellers page", () => {
  it("detects bid-only page", () => {
    expect(isNoSellersPage("There are no sellers to buy from right now\nGood Offer\nReview Offer")).toBe(true);
  });
  it("an item StockX does not sell in Switzerland has its own words, same verdict", () => {
    const page = "LEGO Disney Castle\nThis item is not available to be bought in your region.";
    expect(isNoSellersPage(page)).toBe(true);
    expect(isRegionRefusedPage(page)).toBe(true);
    expect(isRegionRefusedPage("There are no sellers to buy from right now")).toBe(false);
    expect(isRegionRefusedDetail(REGION_REFUSED_DETAIL)).toBe(true);
    expect(isRegionRefusedDetail("no sellers (offer-only page, not clicked)")).toBe(false);
  });
  it("checkout with Review Order is not no-sellers", () => {
    expect(isNoSellersPage("Subtotal CHF 152\nReview Order")).toBe(false);
  });
});

describe("size tokens", () => {
  it("youth gets Y", () => {
    expect(convertEuToUs("35", { title: "Jordan 1 Travis Scott (PS)", brand: "Air Jordan" })).toMatch(/Y$/);
  });
  it("women via slug gets W", () => {
    expect(convertEuToUs("38", { title: "Ugg Classic Mini", brand: "UGG", slug: "ugg-classic-mini-ii-boot-chestnut-w" })).toMatch(/W$/);
  });
});

describe("classifyCheckoutResult", () => {
  it("Cloudflare / hydrate = retry, never a verdict", () => {
    for (const reason of ["proxy_blank", "express_unparsed", "price_moved", "oos", "bot_fail"]) {
      expect(classifyCheckoutResult({ kind: "needs_human", reason, detail: "x" }).kind).toBe("retry");
    }
  });
  it("real verdicts", () => {
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "margin_abort" })).toMatchObject({ status: "too_expensive" });
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "oos_no_ask" })).toMatchObject({ status: "no_sellers" });
  });
  it("paid without number is recovered, link fail halts", () => {
    expect(
      classifyCheckoutResult({ kind: "needs_human", reason: "bot_fail", detail: "Paid but no StockX order number parsed" }).kind
    ).toBe("paid_no_number");
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "link_fail" }).kind).toBe("halt");
  });
  it("surplus is its own outcome (not a halt); other link failures still halt", () => {
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "surplus", stockxOrderNumber: "03-X", totalChf: 100, lane: "STANDARD" })).toMatchObject({
      kind: "surplus",
      stockxOrderNumber: "03-X",
      totalChf: 100,
    });
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "link_fail" }).kind).toBe("halt");
  });
  it("first surplus of a pass is skipped, the second halts, no counter fails closed", () => {
    const pass = { count: 0 };
    expect(surplusDecision(pass)).toBe("skip");
    expect(surplusDecision(pass)).toBe("halt");
    expect(surplusDecision({ count: 0 })).toBe("skip");
    expect(surplusDecision(undefined)).toBe("halt");
  });
  it("size grid is a size problem, not Cloudflare", () => {
    expect(classifyCheckoutResult({ kind: "needs_human", reason: "size_grid" })).toMatchObject({ status: "needs_review" });
  });
  it("bought needs a number", () => {
    expect(classifyCheckoutResult({ kind: "easy_buy", stockxOrderNumber: "03-ABC", totalChf: 10 }).kind).toBe("bought");
    expect(classifyCheckoutResult({ kind: "easy_buy", stockxOrderNumber: null }).kind).toBe("paid_no_number");
  });
});

describe("units + state + session", () => {
  it("qty 2 with unit 0 taken needs unit 1", () => {
    expect(missingUnitIndexes(2, [{ unitIndex: 0 }])).toEqual([1]);
    expect(missingUnitIndexes(1, [{ unitIndex: 0 }])).toEqual([]);
  });
  it("too_expensive blocks 3h then reopens", () => {
    const at = 1_000_000;
    expect(stateBlocks({ status: "too_expensive", reason: "m", at }, at + 60_000)).toBe(true);
    expect(stateBlocks({ status: "too_expensive", reason: "m", at }, at + 3 * 3600_000 + 1000)).toBe(false);
    expect(stateBlocks({ status: "bought", reason: "b", at }, at + 99 * 3600_000)).toBe(true);
  });
  it("keeps the IP until 3 fails or expiry", () => {
    const now = 10_000_000;
    expect(shouldRotateSession({ startedAt: now - 60_000, consecutiveFails: 1 }, now)).toBe(false);
    expect(shouldRotateSession({ startedAt: now - 60_000, consecutiveFails: 2 }, now)).toBe(false);
    expect(shouldRotateSession({ startedAt: now - 60_000, consecutiveFails: 3 }, now)).toBe(true);
    expect(shouldRotateSession({ startedAt: now - 51 * 60_000, consecutiveFails: 0 }, now)).toBe(true);
  });
});

describe("single instance lock", () => {
  it("live lock blocks a second worker, stale lock does not", () => {
    expect(lockIsLive(1_000_000 - 10_000, 1_000_000)).toBe(true);
    expect(lockIsLive(1_000_000 - 60_000, 1_000_000)).toBe(false);
    expect(lockIsLive(null, 1_000_000)).toBe(false);
  });
});

describe("lane from order number", () => {
  it("01 express, 03 standard", () => {
    expect(laneFromOrderNumber("01-ABC")).toBe("EXPRESS");
    expect(laneFromOrderNumber("03-ABC")).toBe("STANDARD");
    expect(laneFromOrderNumber("xx")).toBeNull();
  });
});

describe("night buyer card declined", () => {
  it("payment_declined → halt (not retry, not paid_no_number)", () => {
    const o = classifyCheckoutResult({ kind: "needs_human", reason: "payment_declined", detail: "There was an error with your payment method. Please enter a new payment method and try again." });
    expect(o.kind).toBe("halt");
    expect((o as { reason: string }).reason).toContain("card declined — fund/unlock card");
  });
  it("legacy 'Payment not completed' bot_fail with the declined text → halt", () => {
    const o = classifyCheckoutResult({ kind: "needs_human", reason: "bot_fail", detail: "Payment not completed (no charge): Une erreur s'est produite avec votre mode de paiement." });
    expect(o.kind).toBe("halt");
  });
});

describe("night buyer durable cap", () => {
  it("max_attempts state blocks for ever, other states keep the recheck window", () => {
    const capped = { status: "needs_review" as const, reason: "max_attempts:size_grid", at: 0, failCounts: { size_grid: 20 } };
    expect(stateBlocks(capped, 365 * 24 * 3600_000)).toBe(true);
    const parked = { status: "parked" as const, reason: "retry_exhausted:proxy_blank", at: 0, failCounts: { proxy_blank: 12 } };
    expect(stateBlocks(parked, 20 * 60_000)).toBe(false);
  });
});
