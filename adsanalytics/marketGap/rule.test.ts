import { describe, expect, it } from "vitest";

import { MARKET_GAP_CONFIG } from "@/adsanalytics/marketGap/config";
import { decideBucket, isProvenWinner, missingLinkReasons, type RuleInput } from "@/adsanalytics/marketGap/rule";

const RULE = MARKET_GAP_CONFIG.rule;

// A linked lifestyle sneaker in the PUSH band: retail 115 USD -> 126.5 CHF; ask 130 <= 1.1 x 126.5.
const base: RuleInput = {
  inStore: false,
  priceChf: 189,
  askChf: 130,
  retailUsd: 115,
  kind: "lifestyle sneakers",
  product: null,
};

const decide = (patch: Partial<RuleInput>) => decideBucket({ ...base, ...patch }, RULE);

describe("decideBucket (study rule 2026-12-10)", () => {
  it("PUSH: lifestyle sneaker, 150-300 CHF, ask not above 1.10 x retail", () => {
    expect(decide({})).toEqual({ bucket: "PUSH", reasons: ["lifestyle_in_band_not_hype"] });
  });

  it("PUSH band edges are inclusive (150 and 300 CHF, ask exactly 1.10 x retail CHF)", () => {
    expect(decide({ priceChf: 150 }).bucket).toBe("PUSH");
    expect(decide({ priceChf: 300 }).bucket).toBe("PUSH");
    expect(decide({ askChf: 139.15 }).bucket).toBe("PUSH"); // 1.1 x 126.5
    expect(decide({ askChf: 139.16 }).bucket).toBe("NORMAL");
  });

  it("NORMAL with the reason when one PUSH condition fails", () => {
    expect(decide({ askChf: 200 })).toEqual({ bucket: "NORMAL", reasons: ["hype_ask_above_retail"] });
    expect(decide({ priceChf: 301 })).toEqual({ bucket: "NORMAL", reasons: ["price_out_of_push_band"] });
    expect(decide({ kind: "running/performance" })).toEqual({ bucket: "NORMAL", reasons: ["kind_not_pushed"] });
    expect(decide({ kind: "apparel/accessories", priceChf: 400 })).toEqual({ bucket: "NORMAL", reasons: ["kind_not_pushed"] });
  });

  it("HOLD without a StockX / KickDB link", () => {
    expect(decide({ askChf: null })).toEqual({ bucket: "HOLD", reasons: ["no_stockx_ask"] });
    expect(decide({ retailUsd: null })).toEqual({ bucket: "HOLD", reasons: ["no_kickdb_retail"] });
    expect(decide({ priceChf: null })).toEqual({ bucket: "HOLD", reasons: ["no_price"] });
    expect(decide({ askChf: null, retailUsd: 0 })).toEqual({ bucket: "HOLD", reasons: ["no_stockx_ask", "no_kickdb_retail"] });
  });

  it("HOLD under 150 CHF", () => {
    expect(decide({ priceChf: 149 })).toEqual({ bucket: "HOLD", reasons: ["price_lt_150"] });
    expect(decide({ priceChf: 99, retailUsd: null }).reasons).toEqual(["no_kickdb_retail", "price_lt_150"]);
  });

  it("in-store offers are PUSH and never HOLD", () => {
    expect(decide({ inStore: true, askChf: null, retailUsd: null, priceChf: 80 })).toEqual({ bucket: "PUSH", reasons: ["in_store"] });
    expect(decide({ inStore: true, kind: "apparel/accessories" }).bucket).toBe("PUSH");
  });

  it("proven winners (>= 3 conversions, ROAS >= 5 per product) are never held", () => {
    const proven = { conversions: 3, costChf: 100, valueChf: 500 };
    expect(decide({ priceChf: 90, product: proven })).toEqual({ bucket: "NORMAL", reasons: ["proven_winner_not_held", "price_lt_150", "price_out_of_push_band"] });
    expect(decide({ retailUsd: null, product: proven }).bucket).toBe("NORMAL");
    // Not proven: too few conversions, or ROAS under 5.
    expect(decide({ priceChf: 90, product: { conversions: 2, costChf: 10, valueChf: 500 } }).bucket).toBe("HOLD");
    expect(decide({ priceChf: 90, product: { conversions: 5, costChf: 100, valueChf: 499 } }).bucket).toBe("HOLD");
  });

  it("a proven winner can still be PUSH when it is in the band and linked", () => {
    const proven = { conversions: 4, costChf: 50, valueChf: 400 };
    expect(decide({ product: proven })).toEqual({ bucket: "PUSH", reasons: ["lifestyle_in_band_not_hype"] });
  });
});

describe("helpers", () => {
  it("isProvenWinner counts conversions with no recorded cost as proven", () => {
    expect(isProvenWinner({ conversions: 3, costChf: 0, valueChf: 300 }, RULE)).toBe(true);
    expect(isProvenWinner({ conversions: 3, costChf: 0, valueChf: 0 }, RULE)).toBe(false);
    expect(isProvenWinner(null, RULE)).toBe(false);
  });

  it("missingLinkReasons is empty for a linked offer", () => {
    expect(missingLinkReasons(base)).toEqual([]);
  });
});
