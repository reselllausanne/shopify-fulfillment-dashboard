import { describe, expect, it } from "vitest";
import { extractVariantEan, extractVariantGtin } from "@/galaxus/kickdb/client";
import { carriesNoGtin, officialGtin, withOfficialGtins } from "@/galaxus/gtin/officialGtins";

const CLASSIC = "nike-air-force-1-low-white-07";
const WOMEN = "nike-air-force-1-low-white-2018-w";
const UTOPIA = "nike-air-force-1-low-07-white-travis-scott-cactus-jack-utopia-edition";

describe("officialGtin (Nike codes, 2026-12-26)", () => {
  it("StockX's wrong size codes are replaced by Nike's code for the size", () => {
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "40", gtin: "194500874961" })).toBe("194500874909");
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "EU 44", gtin: "194500875005" })).toBe("194500874961");
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "46", gtin: "088725613934" })).toBe("194500875005");
    expect(officialGtin({ urlKey: WOMEN, sizeEu: "41", gtin: "65393987" })).toBe("194954083438");
  });
  it("the right code keeps its written form", () => {
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "42.5", gtin: "0194500874947" })).toBe("0194500874947");
  });
  it("a size Nike does not make keeps its own code, loses a code of another size", () => {
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "48", gtin: "883412741000" })).toBe("883412741000");
    expect(officialGtin({ urlKey: CLASSIC, sizeEu: "48", gtin: "194500875036" })).toBeNull();
  });
  it("the Utopia edition never carries a barcode", () => {
    expect(officialGtin({ urlKey: UTOPIA, sizeEu: "41", gtin: "194500874923" })).toBeNull();
    expect(officialGtin({ urlKey: UTOPIA, sizeEu: "41", gtin: null })).toBeNull();
  });
  it("another product loses a classic code, keeps its own", () => {
    expect(officialGtin({ urlKey: "some-other-shoe", sizeEu: "44", gtin: "194500874961" })).toBeNull();
    expect(officialGtin({ urlKey: "some-other-shoe", sizeEu: "44", gtin: "196151824432" })).toBe("196151824432");
    expect(officialGtin({ urlKey: null, sizeEu: null, gtin: null })).toBeNull();
  });
});

describe("lots (2026-12-28)", () => {
  it("a lot never carries the barcode of the single box, whatever the import", () => {
    const slug = "2026-pokemon-mega-evoltion-30th-celebration-booster-bundle-2x-lot";
    expect(officialGtin({ urlKey: slug, sizeEu: null, gtin: "196214145207" })).toBeNull();
    const out = withOfficialGtins({ slug, variants: [{ id: "v", gtin: "196214145207", identifiers: [{ identifier: "0196214145207", identifier_type: "EAN" }] }] });
    expect(extractVariantGtin(out.variants[0])).toBeNull();
    expect(extractVariantEan(out.variants[0])).toBeNull();
    for (const s of ["pokemon-tcg-151-booster-bundle-10x-lot", "panini-prizm-6x-lot-2", "etb-2x-bundle"]) expect(carriesNoGtin(s)).toBe(true);
  });
  it("shoes and singles with an x or the word lot keep theirs", () => {
    for (const s of ["nike-dunk-low-off-white-lot-47", "adidas-ultra-boost-5x-carbon", "2026-pokemon-mega-evoltion-30th-celebration-booster-bundle", null]) expect(carriesNoGtin(s)).toBe(false);
  });
});

describe("withOfficialGtins (whole StockX payload, as the live price ticks read it)", () => {
  const upc = (...codes: string[]) => codes.map((identifier) => ({ identifier, identifier_type: "UPC" }));
  const size = (eu: string, ...codes: string[]) => ({ id: `v${eu}`, sizes: [{ size: "US M 8", type: "us m" }, { size: `EU ${eu}`, type: "eu" }], identifiers: upc(...codes) });

  it("keeps only Nike's code on each size of the classic pair (StockX list of 2026-12-27)", () => {
    const out = withOfficialGtins({
      slug: CLASSIC,
      variants: [size("41", "194500874930", "194500874961", "194500874923"), size("42", "194500874923", "194500874978"), size("43", "194500874923", "194500874930"), size("35.5")],
    });
    expect(out.variants.map((v) => extractVariantGtin(v as never))).toEqual(["194500874923", "194500874930", "194500874954", "194500874831"]);
    expect(out.variants.map((v) => extractVariantEan(v as never))).toEqual([null, null, null, null]);
  });
  it("empties the Utopia edition", () => {
    const out = withOfficialGtins({ slug: UTOPIA, variants: [{ ...size("43", "194500874954"), gtin: "194500874954", ean: "0194500874954" }] });
    expect(extractVariantGtin(out.variants[0] as never)).toBeNull();
    expect(extractVariantEan(out.variants[0] as never)).toBeNull();
  });
  it("another product only loses the classic codes; an untouched payload is the same object", () => {
    const other = withOfficialGtins({ slug: "some-other-shoe", variants: [size("44", "194500874961", "196151824432")] });
    expect(extractVariantGtin(other.variants[0] as never)).toBe("196151824432");
    const clean = { slug: "some-other-shoe", variants: [size("44", "196151824432")] };
    expect(withOfficialGtins(clean)).toBe(clean);
    expect(withOfficialGtins(undefined)).toBeUndefined();
  });
  it("applied twice gives the same codes", () => {
    const once = withOfficialGtins({ slug: CLASSIC, variants: [size("44", "194500875005")] });
    expect(withOfficialGtins(once)).toEqual(once);
  });
});
