import { describe, expect, it } from "vitest";
import { skuCaseVariants } from "./skuCaseVariants";

describe("skuCaseVariants", () => {
  it("returns raw, upper and lower spellings without duplicates", () => {
    expect(skuCaseVariants(["Dd1391-100", "nike-dunk-low"])).toEqual([
      "Dd1391-100",
      "DD1391-100",
      "dd1391-100",
      "nike-dunk-low",
      "NIKE-DUNK-LOW",
    ]);
  });

  it("drops empties and trims", () => {
    expect(skuCaseVariants(["", null, undefined, "  AB1234 "])).toEqual(["AB1234", "ab1234"]);
  });
});
