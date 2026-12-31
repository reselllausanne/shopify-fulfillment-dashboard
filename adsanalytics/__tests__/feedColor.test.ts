import { describe, expect, it } from "vitest";
import { feedColor } from "@/adsanalytics/merchant/feedColor";
import { planColorWrites, productIdOfOffer, sendColors } from "@/adsanalytics/merchant/feedColorJob";

describe("feedColor", () => {
  it.each([
    ["Core Black/Cloud White/Gum", "Noir/Blanc/Marron"],
    ["White/University Red", "Blanc/Rouge"],
    ["Black/Black/Metallic Gold", "Noir/Doré"],
    ["Sail/Midnight Navy/Coconut Milk/University Red", "Blanc cassé/Bleu marine/Rouge"],
    ["Light Liquid Lime/Pistachio Frost/Lime Ice/Black", "Vert/Noir"],
    ["Black/University Gold", "Noir/Jaune"],
    ["Dark Titanium", "Gris"],
    ["Off-White/Pink", "Blanc cassé/Rose"],
  ])("%s -> %s", (colorway, expected) => {
    expect(feedColor(colorway, "fr")).toBe(expected);
  });

  it("writes in the language of the feed", () => {
    expect(feedColor("Core Black/Cloud White", "de")).toBe("Schwarz/Weiß");
    expect(feedColor("Core Black/Cloud White", "en")).toBe("Black/White");
  });

  it("never sends multicolour, and reads the name when the colourway says nothing", () => {
    expect(feedColor("Multi-Color/Multi-Color", "fr")).toBeNull();
    expect(feedColor("Multi-Color/Black", "fr")).toBe("Noir");
    expect(feedColor("", "fr", "Saucony ProGrid Omni 9 Green Black Silver Orange, 39")).toBe("Vert/Noir/Argenté");
    expect(feedColor(null, "fr", "Golden Goose Super-Star, 40")).toBeNull();
    expect(feedColor(null, "fr", "Nike Air Force 1 x Off-White MoMA, 42")).toBeNull();
  });

  it("stays within three colours and Google's 100 characters", () => {
    const value = feedColor("Midnight Navy/Coconut Milk/Light Blue/Black/White", "fr") as string;
    expect(value.split("/")).toHaveLength(3);
    expect(value.length).toBeLessThanOrEqual(100);
  });
});

describe("planColorWrites", () => {
  it("skips what was sent and counts what has no colour", () => {
    const offers = ["1", "2", "3"].map((p) => ({ offerId: `shopify_CH_${p}_9`, title: "Nike Test, 40" }));
    const plan = planColorWrites(offers, new Map([["1", "Black"], ["2", "White"]]), "fr", new Set(["shopify_CH_2_9"]));
    expect(plan).toEqual({ writes: [{ offerId: "shopify_CH_1_9", color: "Noir" }], withoutColor: 1, alreadySent: 1 });
    expect(productIdOfOffer("other-id")).toBeNull();
  });
});

describe("sendColors", () => {
  const writes = Array.from({ length: 1000 }, (_, i) => ({ offerId: `shopify_CH_${i}_1`, color: "Noir" }));

  it("sends each offer once", async () => {
    const seen: string[] = [];
    const send = async (_m: string, _s: string, product: { offerId: string }) => (seen.push(product.offerId), {});
    const result = await sendColors(writes, "EUR-FR-FR", "fr", { perSecond: 1e6, concurrency: 20, send });
    expect(result).toMatchObject({ sent: 1000, failed: 0 });
    expect(new Set(seen).size).toBe(1000);
  });

  it("stops when Google refuses everything", async () => {
    const send = async () => Promise.reject(new Error("refused"));
    const result = await sendColors(writes, "EUR-FR-FR", "fr", { perSecond: 1e6, concurrency: 20, send });
    expect(result.failed).toBeLessThan(250);
    expect(result.errors[0]).toContain("stopped");
  });
});
