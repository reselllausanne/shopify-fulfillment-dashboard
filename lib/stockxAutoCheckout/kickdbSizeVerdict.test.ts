import { describe, expect, it } from "vitest";
import { sizeVerdictFromVariants } from "./kickdbSizeUs";

const v = (sizeEu: string | null, sizeUs: string | null) => ({ sizeEu, sizeUs });

describe("sizeVerdictFromVariants (EU read on the product's own StockX chart)", () => {
  it("EU → exact StockX token (Jordan 4 Black Cat EU 43 = US M 9.5)", () => {
    expect(sizeVerdictFromVariants([v("42.5", "US M 9"), v("43", "US M 9.5")], "43")).toEqual({ kind: "exact", us: "9.5" });
    expect(sizeVerdictFromVariants([v("38", "US W 7")], "EU 38")).toEqual({ kind: "exact", us: "7W" });
  });

  it("trusts the StockX chart over a brand chart (adidas Superstar kids EU 38 = 5.5Y, not 6Y)", () => {
    expect(sizeVerdictFromVariants([v("38", "US 5.5Y"), v("38 2/3", "US 6Y")], "38")).toEqual({ kind: "exact", us: "5.5Y" });
  });

  it("size missing from the chart or no usable token: never bought", () => {
    expect(sizeVerdictFromVariants([v("40", "US M 7"), v("41", "US M 8")], "45").kind).toBe("no_match");
    expect(sizeVerdictFromVariants([v("38", "US 6")], "38").kind).toBe("no_match");
    expect(sizeVerdictFromVariants([v("39/41", "")], "39/41").kind).toBe("no_match");
  });

  it("no EU chart (apparel, US numbers in the EU column): brand chart fallback", () => {
    expect(sizeVerdictFromVariants([v(null, "M"), v("", "L")], "M").kind).toBe("no_eu_chart");
    expect(sizeVerdictFromVariants([v("10", "US M 10"), v("13", "US M 13")], "42.5").kind).toBe("no_eu_chart");
  });

  it("numbered apparel: EU 3 = US 3", () => {
    expect(sizeVerdictFromVariants([v("1", "US 1"), v("3", "US 3")], "3")).toEqual({ kind: "exact", us: "3" });
  });
});
