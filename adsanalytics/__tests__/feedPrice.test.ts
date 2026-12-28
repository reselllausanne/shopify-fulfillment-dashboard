import { describe, expect, it } from "vitest";
import { PRICE_FEEDS, planPriceWrites, sendPrices, toMicros, variantIdOfOffer } from "@/adsanalytics/merchant/feedPriceJob";

const offer = (variant: number) => `shopify_CH_1_${variant}`;

describe("French prices", () => {
  it("reads amounts to the cent", () => {
    expect(toMicros("205.95")).toBe(205_950_000);
    expect(toMicros("1841.95")).toBe(1_841_950_000);
    expect(variantIdOfOffer("shopify_CH_14824416936322_53394657509762")).toBe("53394657509762");
    expect(variantIdOfOffer("something-else")).toBeNull();
  });

  it("sends only the prices that differ, and never an unknown or zero price", () => {
    const google = new Map([[offer(1), 100_950_000], [offer(2), 90_950_000], [offer(3), 50_950_000], [offer(4), 50_950_000]]);
    const shop = new Map([["1", 100_950_000], ["2", 120_950_000], ["3", 0]]);
    expect(planPriceWrites(google, shop)).toEqual({
      writes: [{ offerId: offer(2), amountMicros: "120950000" }],
      exact: 1,
      notRead: 2,
    });
  });

  it("sends the price alone, in the currency of the feed", async () => {
    const calls: unknown[] = [];
    const send = async (...args: unknown[]) => (calls.push(args), {});
    await sendPrices([{ offerId: offer(2), amountMicros: "120950000" }], PRICE_FEEDS[0], { perSecond: 100, concurrency: 1, send });
    expect(calls).toEqual([
      [
        "669442699",
        "accounts/669442699/dataSources/10808476650",
        { offerId: offer(2), contentLanguage: "fr", feedLabel: "EUR-FR-FR" },
        { price: { amountMicros: "120950000", currencyCode: "EUR" } },
      ],
    ]);
  });
});
