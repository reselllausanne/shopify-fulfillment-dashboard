import { describe, expect, it } from "vitest";
import { gtinLeadingZeroVariants, stripGtinLeadingZeros } from "./gtinLeadingZeros";

describe("gtinLeadingZeroVariants", () => {
  it("expands a GTIN-14 to the 12/13/14-digit spellings KickDB may hold", () => {
    expect(gtinLeadingZeroVariants(["00196975176311"])).toEqual([
      "196975176311",
      "0196975176311",
      "00196975176311",
    ]);
  });

  it("keeps a 13-digit EAN and its 14-digit form, dedupes inputs", () => {
    expect(gtinLeadingZeroVariants(["4066765432100", "04066765432100"])).toEqual([
      "4066765432100",
      "04066765432100",
    ]);
  });

  it("ignores empty or all-zero input", () => {
    expect(gtinLeadingZeroVariants(["", "0000"])).toEqual([]);
  });
});

describe("stripGtinLeadingZeros", () => {
  it("strips zeros and non-digits", () => {
    expect(stripGtinLeadingZeros("00196975176311")).toBe("196975176311");
    expect(stripGtinLeadingZeros(" 0 0123 ")).toBe("123");
  });
});
