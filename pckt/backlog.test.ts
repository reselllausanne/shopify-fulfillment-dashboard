import { describe, expect, it } from "vitest";
import { planPriceRefresh, sweepShare } from "./backlog";
import { compatAskSignature } from "./ingest";

describe("planPriceRefresh", () => {
  it("keeps what does not fit instead of dropping it", () => {
    const plan = planPriceRefresh(["a", "b", "c"], [], 2, 10);
    expect(plan.take).toEqual(["a", "b"]);
    expect(plan.backlog).toEqual(["c"]);
    expect(plan.dropped).toBe(0);
  });

  it("reads what has waited longest first, a product named again keeps its place", () => {
    const plan = planPriceRefresh(["x", "c"], ["b", "c", "d"], 3, 10);
    expect(plan.take).toEqual(["b", "c", "d"]);
    expect(plan.backlog).toEqual(["x"]);
  });

  it("lets the safety sweep read little while changes wait, but never stops it", () => {
    expect([sweepShare(16_071, 2_000), sweepShare(1, 100), sweepShare(0, 2_000)]).toEqual([200, 20, 2_000]);
  });

  it("bounds the backlog and counts the overflow", () => {
    const plan = planPriceRefresh(["a", "b", "c", "d", "e"], [], 1, 2);
    expect(plan.take).toEqual(["a"]);
    expect(plan.backlog).toEqual(["b", "c"]);
    expect(plan.dropped).toBe(2);
  });
});

describe("compatAskSignature", () => {
  const payload = (ask: number, asks: number, at: string, bid = 10) => ({
    id: "p",
    variants: [
      {
        id: "v1",
        lowest_ask: ask,
        total_asks: asks,
        updated_at: at,
        prices: [
          { type: "STANDARD", price: ask, asks, bids: 3, highest_bid: bid, updated_at: at },
          { type: "EXPRESS_SHIPPED", price: ask + 50, asks: 1, bids: 0, highest_bid: 0, updated_at: at },
        ],
      },
    ],
  });

  it("ignores timestamps and bids", () => {
    expect(compatAskSignature(payload(100, 4, "2026-12-10T10:00:00Z"))).toBe(
      compatAskSignature(payload(100, 4, "2026-12-10T12:00:00Z", 55))
    );
  });

  it("changes when an ask or the ask count moves", () => {
    const base = compatAskSignature(payload(100, 4, "t"));
    expect(compatAskSignature(payload(101, 4, "t"))).not.toBe(base);
    expect(compatAskSignature(payload(100, 3, "t"))).not.toBe(base);
  });

  it("changes when a lane disappears", () => {
    const a = payload(100, 4, "t");
    const b = payload(100, 4, "t");
    b.variants[0]!.prices = b.variants[0]!.prices.slice(0, 1);
    expect(compatAskSignature(a)).not.toBe(compatAskSignature(b));
  });
});
