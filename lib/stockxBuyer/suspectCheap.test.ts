import { describe, expect, it } from "vitest";
import { suspectCheapVerdict } from "./suspectCheap";
import { classifyResult } from "./policy";

describe("suspect cheap guard", () => {
  it("flags StockX far below retail", () => {
    const v = suspectCheapVerdict({ stockxChf: 60, retailChf: 200 });
    expect(v.suspect).toBe(true);
    expect(v.detail).toMatch(/30% of retail/);
  });
  it("passes legit cheap Ugg (104 vs 286 = 37%)", () => {
    expect(suspectCheapVerdict({ stockxChf: 107.08, retailChf: 286 }).suspect).toBe(false);
  });
  it("passes when no retail reference", () => {
    expect(suspectCheapVerdict({ stockxChf: 50, retailChf: null }).suspect).toBe(false);
  });
  it("parks the pair for review, never retries", () => {
    const o = classifyResult({ kind: "needs_human", reason: "suspect_cheap", detail: "x" });
    expect(o).toMatchObject({ kind: "verdict", status: "needs_review", reason: "suspect_cheap" });
  });
});
