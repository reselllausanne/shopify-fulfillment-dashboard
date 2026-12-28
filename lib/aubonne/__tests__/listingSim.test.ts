import { describe, expect, it } from "vitest";
import { simRound, type SimStyle } from "../listingSim";

const NOW = new Date("2026-12-29T10:00:00Z");
const style = (level: string, over: Partial<SimStyle> = {}): SimStyle => ({
  styleColor: "AA0000-001",
  tagPriceChf: 50,
  priceSeenAt: "2026-12-28T10:00:00Z",
  checked: true,
  sizes: [{ gtin: "1", sizeEu: "42", level, sellExVatChf: 90, netRevenueChf: 75 }],
  ...over,
});

describe("simRound", () => {
  it("lists a size in stock, then delists it when the shelf runs low", () => {
    const first = simRound(null, [style("HIGH")], NOW);
    expect(first.events.map((e) => [e.type, e.profitChf])).toEqual([["in", 25]]);
    const second = simRound(first.state, [style("LOW")], NOW);
    expect(second.events.map((e) => [e.type, e.reason])).toEqual([["out", "stock bas"]]);
    expect(second.state.listed).toEqual({});
  });

  it("delists when Nike does not answer or the store price is old", () => {
    const { state } = simRound(null, [style("HIGH")], NOW);
    expect(simRound(state, [style("HIGH", { checked: false, sizes: [] })], NOW).events[0].reason).toBe("Nike n'a pas répondu");
    expect(simRound(state, [style("HIGH", { priceSeenAt: "2026-12-01T00:00:00Z" })], NOW).events[0].reason).toBe("prix magasin trop vieux");
  });

  it("never lists below the minimum profit", () => {
    expect(simRound(null, [style("HIGH", { tagPriceChf: 70 })], NOW).events).toEqual([]);
  });
});
