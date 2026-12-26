import { describe, expect, it } from "vitest";
import { planWebStockSweep } from "@/shopify/stx/webStockSweepPlan";

const base = { candidates: 900_000, max: 5000, maxShare: 0.05 };

describe("planWebStockSweep", () => {
  it("sends nothing when nothing is sold out", () => {
    expect(planWebStockSweep({ ...base, drop: 0 })).toEqual({ send: 0, deferred: 0, blocked: false });
  });

  it("sends a normal night's handful in full", () => {
    expect(planWebStockSweep({ ...base, drop: 37 })).toEqual({ send: 37, deferred: 0, blocked: false });
  });

  it("never stalls on a backlog above the cap: sends the cap, the rest next night", () => {
    // 2026-12-26: 11 402 sizes, the old code sent none of them.
    expect(planWebStockSweep({ ...base, drop: 11_402 })).toEqual({ send: 5000, deferred: 6402, blocked: false });
  });

  it("blocks a list that is a big share of the catalogue (broken query, StockX feed down)", () => {
    expect(planWebStockSweep({ ...base, drop: 600_000 })).toEqual({ send: 0, deferred: 0, blocked: true });
  });

  it("trusts any list up to the cap, even on a small catalogue", () => {
    expect(planWebStockSweep({ drop: 40, candidates: 100, max: 5000, maxShare: 0.05 })).toEqual({
      send: 40,
      deferred: 0,
      blocked: false,
    });
  });

  it("a one-off larger cap clears the whole backlog in one pass", () => {
    expect(planWebStockSweep({ ...base, max: 15_000, drop: 11_402 })).toEqual({ send: 11_402, deferred: 0, blocked: false });
  });
});
