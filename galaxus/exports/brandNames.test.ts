import { describe, expect, it } from "vitest";
import { galaxusBrandName } from "./brandNames";

describe("galaxusBrandName", () => {
  it("sends the brand, not the product line", () => {
    expect(galaxusBrandName("Clarks shoes")).toBe("Clarks");
    expect(galaxusBrandName("Lacoste Kids")).toBe("Lacoste");
    expect(galaxusBrandName("Cmp - collective (of) moving people")).toBe("CMP");
  });
  it("decodes HTML codes", () => {
    expect(galaxusBrandName("Stanley &amp; Stella")).toBe("Stanley & Stella");
    expect(galaxusBrandName("&#039;47 Brand")).toBe("'47 Brand");
  });
  it("leaves every other brand alone", () => {
    for (const b of ["Clarks", "DC Shoes", "Jack & jones kids", "Adidas Spezial", "Nike", ""]) expect(galaxusBrandName(b)).toBe(b);
  });
});
