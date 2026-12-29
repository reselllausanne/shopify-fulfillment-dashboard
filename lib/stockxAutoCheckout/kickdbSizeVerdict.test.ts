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
  });

  it("plain US labels on an adult chart: the EU tile (#8357 NB 9060 in 39.5); on a kids chart: never bought", () => {
    expect(sizeVerdictFromVariants([v("39.5", "US 6.5"), v("47.5", "US 13")], "39.5")).toEqual({ kind: "eu_only", eu: "39.5" });
    expect(sizeVerdictFromVariants([v("38", "US 5.5"), v("38 2/3", "US 6"), v("40", "US 7")], "38").kind).toBe("no_match");
  });

  it("EU-only chart (Moon Boot 39/41, no US label): buy the EU tile itself", () => {
    const chart = [v("36/38", null), v("39/41", null), v("42/44", null)];
    expect(sizeVerdictFromVariants(chart, "39/41")).toEqual({ kind: "eu_only", eu: "39/41" });
    expect(sizeVerdictFromVariants(chart, "EU 42/44")).toEqual({ kind: "eu_only", eu: "42/44" });
    expect(sizeVerdictFromVariants(chart, "40").kind).toBe("no_match");
  });

  it("no EU chart (apparel, US numbers in the EU column): brand chart fallback", () => {
    expect(sizeVerdictFromVariants([v(null, "M"), v("", "L")], "M").kind).toBe("no_eu_chart");
    expect(sizeVerdictFromVariants([v("10", "US M 10"), v("13", "US M 13")], "42.5").kind).toBe("no_eu_chart");
  });

  it("#8175: US numbers in the EU column, Shopify half size missing from the rows → US path", () => {
    const chart = ["5", "6", "7", "8", "9", "10", "11", "12", "13"].map((n) => v(n, `US M ${n}`));
    expect(sizeVerdictFromVariants(chart, "8.5").kind).toBe("no_eu_chart");
    expect(sizeVerdictFromVariants(chart, "9")).toEqual({ kind: "exact", us: "9" });
  });

  it("#7979: Shopify label already a kids token (7Y) is the StockX token", () => {
    expect(sizeVerdictFromVariants([v("38", "US 5.5Y")], "7Y")).toEqual({ kind: "exact", us: "7Y" });
    expect(sizeVerdictFromVariants([], "US 13C")).toEqual({ kind: "exact", us: "13C" });
  });

  it("#8225: letter size missing from the EU column but on the US column is the StockX token", () => {
    const chart = [v("XS", "US XS"), v("S", "US S"), v(null, "US M"), v("L", "US L"), v("XL", "US XL")];
    expect(sizeVerdictFromVariants(chart, "M")).toEqual({ kind: "exact", us: "M" });
    expect(sizeVerdictFromVariants(chart, "XXL").kind).toBe("no_match");
  });

  it("#8299: letter size with both labels is the same letter; a different US letter is not guessed", () => {
    const chart = [v(null, "US XXS"), v("XS", "US XS"), v("S", "US S"), v(null, "US M"), v("L", "US L")];
    expect(sizeVerdictFromVariants(chart, "S")).toEqual({ kind: "exact", us: "S" });
    expect(sizeVerdictFromVariants(chart, "M")).toEqual({ kind: "exact", us: "M" });
    expect(sizeVerdictFromVariants([v("M", "US S"), v("L", "US M")], "M").kind).toBe("no_match");
  });

  it("#8236: plain US label on an adult EU size goes the brand chart / EU tile way; kids stay blocked", () => {
    const chart = [v("47", "US 12.5"), v("47.5", "US 13"), v("49", "US 14")];
    expect(sizeVerdictFromVariants(chart, "47.5")).toEqual({ kind: "eu_only", eu: "47.5" });
    expect(sizeVerdictFromVariants([v("38", "US 6"), v("40", "US 7")], "40").kind).toBe("no_match");
  });

  it("numbered apparel: EU 3 = US 3", () => {
    expect(sizeVerdictFromVariants([v("1", "US 1"), v("3", "US 3")], "3")).toEqual({ kind: "exact", us: "3" });
  });
});
