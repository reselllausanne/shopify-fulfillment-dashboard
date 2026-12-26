import { describe, expect, it } from "vitest";
import { officialGtin } from "@/galaxus/gtin/officialGtins";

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
