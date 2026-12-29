import { describe, expect, it } from "vitest";

import { isFallbackFamily, modelFamily, productKind, sizeFromTitle } from "@/adsanalytics/marketGap/family";

// Real feed titles with the family / kind the validation study (2026-12-10) assigned.
const CASES: Array<[title: string, brand: string, family: string, kind: string, size: string]> = [
  ["Essentials Shorts Light Oatmeal (SS22), S", "fear of god", "FOG Essentials shorts", "apparel/accessories", "S"],
  ["Fear of God Essentials Fleece-Hoodie, Hellgrau meliert, S", "fear of god", "FOG Essentials hoodie/sweat", "apparel/accessories", "S"],
  ["Alo Accolade 1/4 Zip Pullover Black, S", "alo yoga", "Alo hoodie/sweat", "apparel/accessories", "S"],
  ["Supreme Hanes Boxershorts (4er-Pack) Weiß, M", "supreme", "Supreme Hanes", "apparel/accessories", "M"],
  ["Nike Air Max Plus Triple Black, 43", "nike", "Air Max Plus", "lifestyle sneakers", "43"],
  ["New Balance 9060 Mono Cortado, 38.5", "new balance", "NB 9060", "lifestyle sneakers", "38.5"],
  ["adidas BW Army Lux Black Gum, 43 1/3", "adidas", "adidas Bw Army", "lifestyle sneakers", "43 1/3"],
  ["Nike Dunk Low Malt Gold Mini Swoosh (Women's), 39", "nike", "Dunk Low", "lifestyle sneakers", "39"],
  ["Nike Mind 001 Slide Light Smoke Grey, 40", "nike", "Nike Mind", "slides/clogs", "40"],
  ["adidas Samba OG Mule Preloved Brown White (Women's), 38 2/3", "adidas", "Samba OG", "slides/clogs", "38 2/3"],
  ["adidas Yeezy Foam RNR Onyx, 38", "adidas", "Yeezy Foam", "slides/clogs", "38"],
  ["Nike Vapor Edge Pro 360 Metallic Platinum Game Royal, 44.5", "nike", "Nike US Football", "football boots", "44.5"],
  ["Nike Zoom Mercurial Superfly 11 Elite FG Breakout Pack, 46", "nike", "Nike Football Mercurial", "football boots", "46"],
  ["adidas F50 League Laceless FG/MG Lamine Yamal Football's Heartbreaker Pack, 39 1/3", "adidas", "adidas Football F50", "football boots", "39 1/3"],
  ["On Running Cloudtilt Black Ivory, 42.5", "on", "On Cloudtilt", "running/performance", "42.5"],
  ["adidas Ultra Boost 1.0 DNA Triple Black, 43 1/3", "adidas", "Ultraboost", "running/performance", "43 1/3"],
  ["Hoka One One Kaha 2 Frost Gore-Tex Oat Milk Sesame (Women's), 39 1/3", "hoka one one", "Hoka (other)", "running/performance", "39 1/3"],
  ["Nike ZoomX Vaporfly Next% 4 Citron Pulse Indigo Burst (für Herren), 43", "nike", "Nike Vaporfly", "running/performance", "43"],
  ["UGG Classic Ultra Mini Platform Boot Chestnut (Damen), 39", "ugg", "UGG Classic Ultra Mini", "boots (UGG etc.)", "39"],
  ["UGG Classic Mini II Stiefel Kastanie (Damen), 39", "ugg", "UGG Classic Mini", "boots (UGG etc.)", "39"],
  ["UGG Lowmel Chestnut (Women's), 36", "ugg", "UGG Lowmel", "boots (UGG etc.)", "36"],
  ["Nike HyperKO 3 Black White, 43", "nike", "Nike Basketball Hyperko", "basketball perf", "43"],
  ["Nike Sabrina 3 Me vs. Me (Women's), 38", "nike", "Nike Basketball Sabrina", "basketball perf", "38"],
  ["Nike Kobe 9 Elite Low EM Protro White Court Purple, 42.5", "nike", "Nike Basketball Kobe", "basketball perf", "42.5"],
  ["Nike Ja 4 Dark Mode, 43", "nike", "Nike Basketball Ja", "basketball perf", "43"],
  ["Alo Yoga Accolade Cotton-Blend Hoodie Black, M", "alo yoga", "Alo hoodie/sweat", "apparel/accessories", "M"],
];

describe("modelFamily / productKind on real feed titles (study parity)", () => {
  it.each(CASES)("%s", (title, brand, family, kind, size) => {
    const f = modelFamily(title, brand);
    expect(f).toBe(family);
    expect(productKind({ title, family: f })).toBe(kind);
    expect(sizeFromTitle(title)).toBe(size);
  });

  it("falls back to brand + first words, marked with ' *'", () => {
    const f = modelFamily("Nike Maxfly 2 White Bright Spruce Barely Green Black, 44.5", "nike");
    expect(f).toBe("Nike Maxfly 2 *");
    expect(isFallbackFamily(f)).toBe(true);
    expect(isFallbackFamily("Dunk Low")).toBe(false);
    expect(modelFamily("Nike Air Max Goadome PRM Schwarz Off Noir, 43", "nike")).toBe("Nike Air Max *");
  });

  it("keeps the study's 'phantom' quirk: a Phantom colourway reads as a football boot", () => {
    // Kept on purpose: the rule's split was validated with it (376 offers, ~CHF 400 / 90 d).
    const title = "Jordan 1 Element Low A/T Phantom Sail, 43";
    const f = modelFamily(title, "jordan");
    expect(f).toBe("Jordan 1 Low");
    expect(productKind({ title, family: f })).toBe("football boots");
    expect(modelFamily("Nike ACG Mountain Fly 2 Low Gore-Tex Phantom Light Silver, 41", "nike")).toBe("Nike Football Phantom");
  });

  it("custom_label_0 = vetements makes any title apparel", () => {
    const title = "Nike Pro THERMA-FIT Hyperwarm Kapuze Schwarz/Weiß";
    const f = modelFamily(title, "nike");
    expect(productKind({ title, family: f })).toBe("lifestyle sneakers");
    expect(productKind({ title, family: f, customLabel0: "vetements" })).toBe("apparel/accessories");
  });
});
