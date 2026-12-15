import { describe, expect, it } from "vitest";
import { findDuplicateOrphans, knownNumbersFromStates, type SentinelNode } from "./duplicateSentinel";
import { classifyResult, outcomeAfterPlaceOrderClick } from "./policy";

const node = (num: string, at: string, title: string, size: string, amount = 80): SentinelNode => ({
  orderNumber: num,
  purchaseDate: at,
  localizedSizeTitle: size,
  amount,
  productVariant: { product: { title } },
});

const NOW = Date.parse("2026-12-11T01:00:00Z");
const SINCE = Date.parse("2026-12-10T20:00:00Z");

describe("duplicate sentinel", () => {
  it("halts on two unlinked buys of the same pair (night 10/11: Saucony EU 45 for #8099)", () => {
    const r = findDuplicateOrphans(
      [
        node("01-NCTSL9EJZ2", "2026-12-10T23:48:00Z", "Saucony ProGrid Omni 9 Black Silver Grey", "EU 45"),
        node("01-BQE1T5MYKY", "2026-12-11T00:20:00Z", "Saucony ProGrid Omni 9 Black Silver Grey", "EU 45"),
        node("03-0W85BZ87EZ", "2026-12-11T00:20:00Z", "Saucony ProGrid Omni 9 Black Silver Grey", "EU 39"),
      ],
      new Set(),
      { sinceMs: SINCE, nowMs: NOW }
    );
    expect(r.orphans).toBe(3);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({ size: "EU 45", orderNumbers: ["01-NCTSL9EJZ2", "01-BQE1T5MYKY"] });
  });

  it("ignores linked buys (multi-unit Galaxus orders), one-off orphans and fresh buys", () => {
    const r = findDuplicateOrphans(
      [
        node("01-SVM1HDTTKN", "2026-12-10T22:00:00Z", "Ugg Classic Mini II", "EU 39"),
        node("01-G1Z8KSH5TP", "2026-12-10T22:05:00Z", "Ugg Classic Mini II", "EU 39"),
        node("01-56WAG9UMB1", "2026-12-10T21:36:00Z", "Nike ACG Rufus Triple Black", "EU 43"),
        node("03-AAAAAAAAAA", "2026-12-11T00:50:00Z", "Nike Dunk Low Panda", "EU 42"),
        node("03-BBBBBBBBBB", "2026-12-11T00:55:00Z", "Nike Dunk Low Panda", "EU 42"),
        node("03-CCCCCCCCCC", "2026-12-10T10:00:00Z", "Nike Dunk Low Panda", "EU 42"),
      ],
      new Set(["01-SVM1HDTTKN", "01-G1Z8KSH5TP"]),
      { sinceMs: SINCE, nowMs: NOW }
    );
    expect(r.groups).toEqual([]);
    expect(r.orphans).toBe(1);
  });

  it("counts numbers written in hold notes as known", () => {
    const k = knownNumbersFromStates([
      { reason: "manual_hold:achat StockX 01-BH1978TUKR 03:13Z non lie" },
      { stockxOrderNumber: "03-1A2KQZQQ8A" },
    ]);
    expect([...k].sort()).toEqual(["01-BH1978TUKR", "03-1A2KQZQQ8A"]);
  });
});

describe("after a real Place Order click", () => {
  it("a crash, a 'no charge' page or a wrong lane is a possible buy, never a retry", () => {
    for (const r of [
      { kind: "aborted", reason: "bot_fail", detail: "batch_exception: Target page, context or browser has been closed" },
      { kind: "needs_human", reason: "bot_fail", detail: "payment not completed (no charge)" },
      { kind: "needs_human", reason: "wrong_lane_only", detail: "lane" },
      { kind: "needs_human", reason: "price_moved", detail: "x" },
    ]) {
      expect(classifyResult(r).kind).not.toBe("paid_no_number");
      expect(outcomeAfterPlaceOrderClick(classifyResult(r)).kind).toBe("paid_no_number");
    }
  });

  it("keeps sure answers: bought and card declined", () => {
    const bought = classifyResult({ kind: "easy_buy", stockxOrderNumber: "03-1A2KQZQQ8A", totalChf: 100 });
    expect(outcomeAfterPlaceOrderClick(bought)).toBe(bought);
    const declined = classifyResult({ kind: "needs_human", reason: "payment_declined", detail: "card declined" });
    expect(outcomeAfterPlaceOrderClick(declined).kind).toBe("halt");
  });
});
