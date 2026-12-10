import { describe, expect, it } from "vitest";

import { MARKET_GAP_CONFIG } from "@/adsanalytics/marketGap/config";
import { computeFamilyStats, shrink } from "@/adsanalytics/marketGap/familyStats";
import { aggregateHistory, type AggRow } from "@/adsanalytics/marketGap/history";
import { applyPreflight, planHashFor, type MarketGapPlanFile } from "@/adsanalytics/marketGap/planFile";
import { stratifiedSample } from "@/adsanalytics/marketGap/sample";

describe("family stats pooling", () => {
  it("shrink pulls a thin rate toward the prior", () => {
    expect(shrink(1, 10, 0.01, 200)).toBeCloseTo((1 + 2) / 210, 10);
    expect(shrink(0, 0, 0.02, 200)).toBeCloseTo(0.02, 10);
    expect(shrink(3, 30, null, 200)).toBeCloseTo(0.1, 10);
  });

  it("a family with few clicks sits near its brand; a big one keeps its own rate", () => {
    const m = (clicks: number, conversions: number) => ({ clicks, costChf: clicks * 0.4, conversions, valueChf: conversions * 200 });
    const stats = computeFamilyStats(
      [
        { family: "Dunk Low", brand: "nike", metrics: m(5000, 50) },
        { family: "Tiny", brand: "nike", metrics: m(10, 2) },
        { family: "Samba OG", brand: "adidas", metrics: m(3000, 15) },
      ],
      MARKET_GAP_CONFIG.report
    );
    const nike = stats.brands.get("nike")!;
    const tiny = stats.families.get("Tiny")!;
    expect(tiny.brand).toBe("nike");
    expect(Math.abs(tiny.cvrPooled! - nike.cvrPooled!)).toBeLessThan(Math.abs(0.2 - nike.cvrPooled!) / 10);
    expect(stats.families.get("Dunk Low")!.cvrPooled).toBeCloseTo(0.01, 3);
  });
});

describe("aggregateHistory", () => {
  const row = (id: string, label0: string, clicks: number, cost: number, conv: number, value: number, title = "T"): AggRow => [id, null, title, "nike", label0, clicks, cost, conv, value];

  it("sums per offer and per product, drops impression-only rows, keeps in-store and label 0", () => {
    const h = aggregateHistory([
      row("shopify_CH_1_11", "sneakers", 3, 1.5, 0, 0, "Nike Dunk Low Panda, 42"),
      row("shopify_ch_1_11", "in_store", 1, 0.5, 1, 150),
      row("shopify_ch_1_12", "", 0, 0, 0, 0),
      row("shopify_ch_1_13", "", 2, 1, 0, 0),
    ]);
    expect([...h.offers.keys()]).toEqual(["shopify_ch_1_11", "shopify_ch_1_13"]);
    const o = h.offers.get("shopify_ch_1_11")!;
    expect(o).toMatchObject({ productId: "1", clicks: 4, costChf: 2, conversions: 1, valueChf: 150, customLabel0: "sneakers", inStoreSeen: true, title: "Nike Dunk Low Panda, 42" });
    expect(h.products.get("1")).toEqual({ clicks: 6, costChf: 3, conversions: 1, valueChf: 150 });
    expect(h.total.costChf).toBe(3);
  });
});

describe("stratifiedSample", () => {
  const active = ["a1", "a2", "a3"];
  const idle = Array.from({ length: 100 }, (_, i) => `i${i}`);

  it("keeps everything with weight 1 without a limit", () => {
    const s = stratifiedSample(active, idle, null);
    expect(s.sampled).toBe(false);
    expect(s.keep.size).toBe(103);
    expect([...s.keep.values()].every((w) => w === 1)).toBe(true);
  });

  it("takes every offer with history first, then a weighted deterministic sample of the rest", () => {
    const s = stratifiedSample(active, idle, 23);
    expect(s.sampled).toBe(true);
    expect(active.every((id) => s.keep.get(id) === 1)).toBe(true);
    const idleKept = [...s.keep.entries()].filter(([id]) => id.startsWith("i"));
    expect(idleKept).toHaveLength(20);
    expect(idleKept.every(([, w]) => w === 5)).toBe(true);
    expect([...stratifiedSample(active, [...idle].reverse(), 23).keep.keys()].sort()).toEqual([...s.keep.keys()].sort());
  });
});

describe("plan file guards", () => {
  const now = new Date("2026-12-10T20:00:00Z");
  const file = (): MarketGapPlanFile => {
    const f: MarketGapPlanFile = {
      kind: "market-gap-plan",
      version: 1,
      ruleVersion: MARKET_GAP_CONFIG.rule.version,
      createdAt: "2026-12-10T19:00:00Z",
      planHash: "",
      merchantId: "669442699",
      feedLabel: "CH",
      languages: ["de", "fr", "en"],
      sampled: false,
      pushEnabled: false,
      ledgerPresent: true,
      labels: MARKET_GAP_CONFIG.labels,
      rule: MARKET_GAP_CONFIG.rule,
      actions: { holdSet: [{ offerId: "shopify_CH_1_2", productId: "1", priceChf: 99, reasons: ["price_lt_150"] }], holdUndo: [], holdSuperseded: [], pushSet: [], pushUndo: [] },
      summary: {},
    };
    f.planHash = planHashFor(f);
    return f;
  };
  const env = { MARKET_GAP_APPLY_ENABLED: "1" };

  it("passes a fresh, full, unedited plan with the right --confirm and the owner gate", () => {
    const f = file();
    expect(applyPreflight(f, f.planHash, env, now)).toEqual([]);
  });

  it("refuses a wrong confirm, an edited file, a sampled or stale plan, and a closed gate", () => {
    const f = file();
    expect(applyPreflight(f, "nope", env, now).join()).toMatch(/--confirm/);
    const edited = { ...f, actions: { ...f.actions, holdSet: [...f.actions.holdSet, { offerId: "shopify_CH_9_9", productId: "9", priceChf: 1, reasons: [] }] } };
    expect(applyPreflight(edited, f.planHash, env, now).join()).toMatch(/edited/);
    const sampled = { ...f, sampled: true };
    sampled.planHash = planHashFor(sampled);
    expect(applyPreflight(sampled, sampled.planHash, env, now).join()).toMatch(/sampled/);
    expect(applyPreflight(f, f.planHash, env, new Date("2026-12-12T20:00:00Z")).join()).toMatch(/old/);
    expect(applyPreflight(f, f.planHash, {}, now).join()).toMatch(/MARKET_GAP_APPLY_ENABLED/);
  });
});
