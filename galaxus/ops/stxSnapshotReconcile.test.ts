import { describe, expect, it } from "vitest";
import { calcGalaxusStxSellFromSourceCost } from "@/galaxus/exports/pricing";
import {
  chunk,
  isStxOfferPriceMismatch,
  planStxScan,
  stxReconcileConfigFromEnv,
  stxScanStateAfter,
} from "@/galaxus/ops/stxSnapshotReconcile";

const cfg = { relTolerance: 0.02, absToleranceChf: 0.5 };

describe("isStxOfferPriceMismatch", () => {
  it("accepts snapshot equal to locked formula", () => {
    const sell = calcGalaxusStxSellFromSourceCost(253)!;
    expect(isStxOfferPriceMismatch(sell, 253, cfg)).toBe(false);
  });
  it("flags the Phantom case (67.53 vs cost 253)", () => {
    expect(isStxOfferPriceMismatch(67.53, 253, cfg)).toBe(true);
  });
  it("flags the Magia EU36.5 case (86.46 vs cost 267.86)", () => {
    expect(isStxOfferPriceMismatch(86.46, 267.86, cfg)).toBe(true);
  });
  it("tolerates sub-tolerance drift", () => {
    const sell = calcGalaxusStxSellFromSourceCost(100)!;
    expect(isStxOfferPriceMismatch(sell + 0.3, 100, cfg)).toBe(false);
  });
  it("ignores invalid DB price", () => {
    expect(isStxOfferPriceMismatch(10, 0, cfg)).toBe(false);
  });
});

describe("helpers", () => {
  it("chunks", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
  it("config defaults + overrides", () => {
    expect(stxReconcileConfigFromEnv({} as NodeJS.ProcessEnv).maxKeys).toBe(5000);
    expect(
      stxReconcileConfigFromEnv({ GALAXUS_STX_RECONCILE_MAX_KEYS: "100" } as unknown as NodeJS.ProcessEnv).maxKeys
    ).toBe(100);
  });
});

describe("incremental scan planning", () => {
  const HOUR = 60 * 60_000;
  const state = { since: new Date(1_000_000), carry: ["STX_1"] };

  it("first run (no state) is a full pass", () => {
    expect(planStxScan(null, 0, 10 * HOUR, { fullEveryMs: 24 * HOUR })).toBeNull();
  });
  it("uses the previous state between two full passes", () => {
    expect(planStxScan(state, 1 * HOUR, 5 * HOUR, { fullEveryMs: 24 * HOUR })).toBe(state);
  });
  it("forces a full pass once fullEveryMs has elapsed", () => {
    expect(planStxScan(state, 1 * HOUR, 25 * HOUR, { fullEveryMs: 24 * HOUR })).toBeNull();
  });
  it("fullEveryMs=0 disables the incremental path", () => {
    expect(planStxScan(state, 1 * HOUR, 2 * HOUR, { fullEveryMs: 0 })).toBeNull();
  });
  it("state without a recorded full pass is not trusted", () => {
    expect(planStxScan(state, 0, 2 * HOUR, { fullEveryMs: 24 * HOUR })).toBeNull();
  });

  it("keeps every matched key and opens the next window before the run start", () => {
    const next = stxScanStateAfter(["STX_1", "STX_2", "STX_1"], 10 * HOUR, {
      maxKeys: 5000,
      incrementalOverlapMs: HOUR / 2,
    });
    expect(next).toEqual({ since: new Date(10 * HOUR - HOUR / 2), carry: ["STX_1", "STX_2"] });
  });
  it("a result that fills the batch may be truncated: next run must be full", () => {
    expect(stxScanStateAfter(["a", "b"], 10 * HOUR, { maxKeys: 2, incrementalOverlapMs: 0 })).toBeNull();
  });
  it("config defaults: daily full pass, 30 min overlap", () => {
    const cfg = stxReconcileConfigFromEnv({} as NodeJS.ProcessEnv);
    expect(cfg.fullEveryMs).toBe(24 * HOUR);
    expect(cfg.incrementalOverlapMs).toBe(HOUR / 2);
    expect(
      stxReconcileConfigFromEnv({ GALAXUS_STX_RECONCILE_FULL_EVERY_MS: "0" } as unknown as NodeJS.ProcessEnv)
        .fullEveryMs
    ).toBe(0);
  });
});
