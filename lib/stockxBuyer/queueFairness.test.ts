import { describe, expect, it } from "vitest";
import {
  addPriority,
  dropPriority,
  galaxusNeedsCheckoutGap,
  galaxusStateStreakOutcome,
  nextFailStreak,
  orderForcedPairs,
  orderReleasedFirst,
  shopifyResultStreakOutcome,
  shouldYieldQueue,
} from "@/lib/stockxBuyer/queueFairness";

describe("queue fairness", () => {
  it("yields to the other queue after 3 hard failures in a row", () => {
    let streak = 0;
    streak = nextFailStreak(streak, "fail");
    streak = nextFailStreak(streak, "fail");
    expect(shouldYieldQueue(streak)).toBe(false);
    streak = nextFailStreak(streak, "fail");
    expect(shouldYieldQueue(streak)).toBe(true);
  });

  it("a successful buy resets the streak", () => {
    expect(nextFailStreak(2, "success")).toBe(0);
    expect(nextFailStreak(2, "ignore")).toBe(2);
  });

  it("pauses only after a line that opened StockX", () => {
    expect(galaxusNeedsCheckoutGap("not_stockx")).toBe(false);
    expect(galaxusNeedsCheckoutGap("too_expensive")).toBe(false);
    expect(galaxusNeedsCheckoutGap("done")).toBe(false);
    expect(galaxusNeedsCheckoutGap("bought")).toBe(true);
    expect(galaxusNeedsCheckoutGap("no_sellers")).toBe(true);
  });

  it("does not count a Galaxus margin refusal toward the yield streak", () => {
    expect(galaxusStateStreakOutcome("too_expensive")).toBe("ignore");
    expect(galaxusStateStreakOutcome("not_stockx")).toBe("ignore");
    expect(galaxusStateStreakOutcome("bought")).toBe("success");
    expect(galaxusStateStreakOutcome("parked")).toBe("fail");
    let streak = 0;
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("too_expensive"));
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("too_expensive"));
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("too_expensive"));
    expect(shouldYieldQueue(streak)).toBe(false);
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("parked"));
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("parked"));
    streak = nextFailStreak(streak, galaxusStateStreakOutcome("parked"));
    expect(shouldYieldQueue(streak)).toBe(true);
  });

  it("puts just-released lines first and keeps the rest in order", () => {
    const items = [
      { id: "a", key: "old" },
      { id: "b", key: "fresh" },
      { id: "c", key: "mid" },
    ];
    expect(orderReleasedFirst(items, ["fresh"], (x) => x.key).map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(addPriority(["a"], ["b", "a"])).toEqual(["a", "b"]);
    expect(dropPriority(["a", "b"], "a")).toEqual(["b"]);
  });

  it("counts bot_fail and currency_eur, not a skipped line", () => {
    expect(shopifyResultStreakOutcome({ kind: "needs_human", reason: "bot_fail" })).toBe("fail");
    expect(shopifyResultStreakOutcome({ kind: "needs_human", reason: "currency_eur" })).toBe("fail");
    expect(shopifyResultStreakOutcome({ kind: "easy_buy", stockxOrderNumber: "03-A" })).toBe("success");
    expect(shopifyResultStreakOutcome({ kind: "skipped", reason: "already_matched" })).toBe("ignore");
  });
});

describe("orderForcedPairs", () => {
  it("oldest order first, stable on ties", () => {
    const a = { id: "a", orderDate: new Date("2026-11-20"), unitIndex: 0 };
    const b = { id: "b", orderDate: new Date("2026-10-01"), unitIndex: 0 };
    const c = { id: "c", orderDate: new Date("2026-10-01"), unitIndex: 1 };
    expect(orderForcedPairs([a, c, b]).map((x) => x.id)).toEqual(["c", "b", "a"]);
  });
});
