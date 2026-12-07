import { describe, expect, it } from "vitest";
import { cheapestLane, galaxusChannel, shouldWriteVerdict } from "./verdictStore";

describe("shouldWriteVerdict", () => {
  it("always writes checkout and live-gate verdicts", () => {
    const seen = new Map<string, number>();
    const v = { source: "checkout" as const, lineKey: "shopify:1", status: "too_expensive", reason: "margin" };
    expect(shouldWriteVerdict(v, 1000, seen)).toBe(true);
    expect(shouldWriteVerdict(v, 1001, seen)).toBe(true);
    expect(shouldWriteVerdict({ ...v, source: "live_gate" }, 1002, seen)).toBe(true);
  });

  it("dedupes queue skips per (lineKey, status, reason) for 24 h", () => {
    const seen = new Map<string, number>();
    const v = { source: "queue_skip" as const, lineKey: "shopify:1", status: "needs_review", reason: "no_slug" };
    expect(shouldWriteVerdict(v, 0, seen)).toBe(true);
    expect(shouldWriteVerdict(v, 60_000, seen)).toBe(false);
    expect(shouldWriteVerdict({ ...v, reason: "no_size" }, 60_000, seen)).toBe(true);
    expect(shouldWriteVerdict(v, 24 * 3_600_000, seen)).toBe(true);
  });

  it("dedupes rebuy sweep skips the same way", () => {
    const seen = new Map<string, number>();
    const v = { source: "rebuy_sweep" as const, lineKey: "shopify:1:rebuy:abc", status: "needs_review", reason: "rebuy_window" };
    expect(shouldWriteVerdict(v, 0, seen)).toBe(true);
    expect(shouldWriteVerdict(v, 15 * 60_000, seen)).toBe(false);
  });
});

describe("cheapestLane", () => {
  it("picks the lowest live lane", () => {
    expect(cheapestLane({ STANDARD: 188.2, EXPRESS: 241.5, EXPEDITED: 230 })).toEqual({ lane: "STANDARD", chf: 188.2 });
    expect(cheapestLane({ EXPRESS: 241.5 })).toEqual({ lane: "EXPRESS", chf: 241.5 });
    expect(cheapestLane({})).toBeNull();
    expect(cheapestLane(null)).toBeNull();
  });
});

describe("galaxusChannel", () => {
  it("maps delivery types", () => {
    expect(galaxusChannel("warehouse_delivery")).toBe("galaxus_wh");
    expect(galaxusChannel("direct_delivery")).toBe("galaxus_dd");
    expect(galaxusChannel(null)).toBe("galaxus_dd");
  });
});
