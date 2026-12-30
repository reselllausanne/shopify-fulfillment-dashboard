import { describe, expect, it, vi } from "vitest";
import { isAlarming, runPriceGuard, staleMessage, underCost, type Offer } from "./watch";

const offer = (sell: number, cost: number, channel: Offer["channel"] = "GALAXUS"): Offer => ({ key: `${sell}-${cost}`, name: "Nike Shox TL", size: "38", sell, cost, channel });
const good = (n: number, channel: Offer["channel"] = "GALAXUS") => Array.from({ length: n }, () => offer(300, 200, channel));

describe("price guard", () => {
  it("finds the offers under cost after fees, with 3 % of tolerance", () => {
    expect(underCost("GALAXUS", [offer(208.84, 317), offer(205, 200), offer(300, 200)]).under).toHaveLength(1);
    expect(underCost("SHOPIFY", [offer(214, 200, "SHOPIFY"), offer(291, 211, "SHOPIFY")]).under).toHaveLength(1);
  });

  it("a few shared shop pages are noise, a wave is not; Galaxus tolerates almost none", () => {
    expect(isAlarming(underCost("SHOPIFY", [...good(500, "SHOPIFY"), ...Array.from({ length: 3 }, () => offer(100, 200, "SHOPIFY"))]))).toBe(false);
    expect(isAlarming(underCost("SHOPIFY", [...good(500, "SHOPIFY"), ...Array.from({ length: 20 }, () => offer(100, 200, "SHOPIFY"))]))).toBe(true);
    expect(isAlarming(underCost("GALAXUS", [...good(5000), ...Array.from({ length: 5 }, () => offer(100, 200))]))).toBe(true);
  });

  it("says when prices stop moving", () => {
    expect(staleMessage({ streamAgeMin: 5, feedAgeMin: 40 })).toBeNull();
    expect(staleMessage({ streamAgeMin: 600, feedAgeMin: 40 })?.message).toBe("Prix StockX plus relus depuis 10 h.");
    expect(staleMessage({ streamAgeMin: null, feedAgeMin: null })?.message.split("\n")).toHaveLength(2);
  });

  it("one channel that fails does not hide the other", async () => {
    const notify = vi.fn(async (_m: { message: string }) => true);
    await runPriceGuard({ freshness: async () => ({ streamAgeMin: 1, feedAgeMin: 1 }), galaxus: async () => [...good(500), ...Array.from({ length: 9 }, () => offer(100, 200))], shop: async () => { throw new Error("shop down"); }, pages: async () => { throw new Error("shop down"); }, notify, log: () => undefined }, true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].message).toContain("Galaxus : 9 offres");
  });
});
