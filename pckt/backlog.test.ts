import { describe, expect, it } from "vitest";
import { planPriceRefresh } from "./backlog";
import { compatAskSignature } from "./ingest";

describe("planPriceRefresh", () => {
  it("keeps what does not fit instead of dropping it", () => {
    const plan = planPriceRefresh(["a", "b", "c"], [], 2, 10);
    expect(plan.take).toEqual(["a", "b"]);
    expect(plan.backlog).toEqual(["c"]);
    expect(plan.dropped).toBe(0);
  });

  it("puts the new wave ahead of the backlog and dedupes", () => {
    const plan = planPriceRefresh(["x", "b"], ["b", "c", "d"], 3, 10);
    expect(plan.take).toEqual(["x", "b", "c"]);
    expect(plan.backlog).toEqual(["d"]);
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
