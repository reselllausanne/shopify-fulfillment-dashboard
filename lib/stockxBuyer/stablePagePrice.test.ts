import { describe, expect, it } from "vitest";
import type { LedgerEvent } from "@/lib/stockxBuyer/ledger";
import type { JobState } from "@/lib/stockxBuyer/policy";
import { priceMovedReads, stablePageTotal, trustStablePage } from "@/lib/stockxBuyer/stablePagePrice";

const MIN = 60_000;
const KEY = "shopify:39444533117314";
const refused = (t: number, page: string, lane = "STANDARD", key = KEY): LedgerEvent => ({
  t,
  ev: "state",
  state: {
    key,
    status: "retry",
    reason: "price_moved",
    at: t,
    tries: 1,
    detail: `live quote mismatch — page ${page} vs live ${lane} 201.67 (Δ +29.03, limit ±16.13, quoted 58s ago)`,
  } as JobState,
});

describe("stable page price", () => {
  it("#8048: three refusals at 230.70 over 40 min → the page total is trusted", () => {
    const events = [refused(0, "230.70"), refused(20 * MIN, "230.70"), refused(40 * MIN, "230.70"), refused(41 * MIN, "99.00", "STANDARD", "other")];
    const reads = priceMovedReads(events, KEY);
    expect(reads).toHaveLength(3);
    expect(stablePageTotal(reads, 41 * MIN)).toMatchObject({ lane: "STANDARD", pageChf: 230.7 });
  });

  it("not enough reads, too short a span, or a moving page → keep the guard", () => {
    expect(stablePageTotal(priceMovedReads([refused(0, "230.70"), refused(40 * MIN, "230.70")], KEY), 41 * MIN)).toBeNull();
    expect(stablePageTotal(priceMovedReads([refused(0, "230.70"), refused(5 * MIN, "230.70"), refused(10 * MIN, "230.70")], KEY), 11 * MIN)).toBeNull();
    expect(stablePageTotal(priceMovedReads([refused(0, "230.70"), refused(20 * MIN, "228.55"), refused(40 * MIN, "230.70")], KEY), 41 * MIN)).toBeNull();
  });

  it("a lane change or stale reads break the run", () => {
    expect(stablePageTotal(priceMovedReads([refused(0, "230.70", "EXPRESS"), refused(20 * MIN, "230.70"), refused(40 * MIN, "230.70")], KEY), 41 * MIN)).toBeNull();
    const day = 24 * 60 * MIN;
    expect(stablePageTotal(priceMovedReads([refused(0, "230.70"), refused(20 * MIN, "230.70"), refused(40 * MIN, "230.70")], KEY), 4 * day)).toBeNull();
  });

  it("only the newest consecutive run counts (older price ignored)", () => {
    const reads = priceMovedReads([refused(0, "228.55"), refused(10 * MIN, "230.70"), refused(30 * MIN, "230.40"), refused(50 * MIN, "230.70")], KEY);
    expect(stablePageTotal(reads, 51 * MIN)?.pageChf).toBe(230.7);
  });

  it("trustStablePage replaces only that lane's reference", () => {
    const hint = { lanes: { STANDARD: 201.67, EXPRESS: 201.67 }, at: 1, source: "pckt_subtotal" as const };
    expect(trustStablePage(hint, { t: 1, lane: "STANDARD", pageChf: 230.7 }).lanes).toEqual({ STANDARD: 230.7, EXPRESS: 201.67 });
  });
});
