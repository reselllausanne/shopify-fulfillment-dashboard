import { describe, expect, it } from "vitest";
import { galaxusPairsBefore, oldestPairMs, splitShopifyByAge } from "@/lib/stockxBuyer/queueFairness";

const day = (d: string) => new Date(`${d}T12:00:00Z`).getTime();
const job = (ref: string, created: string, express = false, rebuyOfCancelled = false) => ({
  ref,
  createdAt: day(created),
  express,
  rebuyOfCancelled,
});
const pair = (id: string, d: string) => ({ id, orderDate: new Date(day(d)) });

describe("oldest order first across Shopify and Galaxus", () => {
  it("Express and rebuys always run, standard waits while Galaxus is older", () => {
    const jobs = [job("#1", "2026-12-11", true), job("#2", "2026-12-12", false, true), job("#3", "2026-12-11")];
    const { now, deferredOldestMs } = splitShopifyByAge(jobs, day("2026-10-27"));
    expect(now.map((j) => j.ref)).toEqual(["#1", "#2"]);
    expect(deferredOldestMs).toBe(day("2026-12-11"));
  });

  it("standard Shopify older than (or same day as) every Galaxus pair runs now", () => {
    const jobs = [job("#a", "2026-10-20"), job("#b", "2026-10-27"), job("#c", "2026-11-05")];
    const { now, deferredOldestMs } = splitShopifyByAge(jobs, day("2026-10-27"));
    expect(now.map((j) => j.ref)).toEqual(["#a", "#b"]);
    expect(deferredOldestMs).toBe(day("2026-11-05"));
  });

  it("no Galaxus backlog: every Shopify line runs, Galaxus is not capped", () => {
    const { now, deferredOldestMs } = splitShopifyByAge([job("#x", "2026-12-12")], null);
    expect(now).toHaveLength(1);
    expect(deferredOldestMs).toBeNull();
  });

  it("Galaxus stops at the oldest waiting Shopify line, pinned pairs always pass", () => {
    const pairs = [pair("g1", "2026-10-27"), pair("g2", "2026-12-10"), pair("g3", "2026-12-12")];
    const pinned = new Set(["g3"]);
    expect(galaxusPairsBefore(pairs, day("2026-12-11"), (p) => pinned.has(p.id)).map((p) => p.id)).toEqual(["g1", "g2", "g3"]);
    expect(galaxusPairsBefore(pairs, day("2026-12-01"), () => false).map((p) => p.id)).toEqual(["g1"]);
    expect(galaxusPairsBefore(pairs, null, () => false)).toHaveLength(3);
  });

  it("oldest pair date", () => {
    expect(oldestPairMs([pair("a", "2026-12-01"), pair("b", "2026-10-27")])).toBe(day("2026-10-27"));
    expect(oldestPairMs([])).toBeNull();
  });
});
