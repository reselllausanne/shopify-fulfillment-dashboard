import { describe, expect, it } from "vitest";
import { pickUrlKeyByTitle } from "./shopifyQueue";

const BLACK_CAT = [
  { urlKey: "nike-jordan-black-cat-premium-basketball-black", name: "Nike Jordan Black Cat Premium Basketball Black" },
  { urlKey: "air-jordan-4-retro-black-cat-2025", name: "Jordan 4 Retro Black Cat (2025)" },
];

describe("pickUrlKeyByTitle", () => {
  it("one style id, two StockX products: the ordered title wins (#7900 bought a ball)", () => {
    expect(pickUrlKeyByTitle(BLACK_CAT, "Jordan 4 Retro Black Cat (2025)")).toEqual({
      urlKey: "air-jordan-4-retro-black-cat-2025",
      ambiguous: false,
    });
    expect(pickUrlKeyByTitle([...BLACK_CAT].reverse(), "Jordan 4 Retro Black Cat (2025)").urlKey).toBe(
      "air-jordan-4-retro-black-cat-2025"
    );
  });

  it("single product: taken as is", () => {
    expect(pickUrlKeyByTitle([{ urlKey: "a", name: "x" }, { urlKey: "a", name: "x" }], null)).toEqual({ urlKey: "a", ambiguous: false });
  });

  it("no clear winner or no title: ambiguous, never a guess", () => {
    const tees = [
      { urlKey: "bape-college-tee-ss25-black", name: "BAPE College Tee SS25 Black" },
      { urlKey: "bape-college-tee-ss25-navy", name: "BAPE College Tee SS25 Navy" },
    ];
    expect(pickUrlKeyByTitle(tees, "BAPE College Tee")).toEqual({ urlKey: null, ambiguous: true });
    expect(pickUrlKeyByTitle(BLACK_CAT, "")).toEqual({ urlKey: null, ambiguous: true });
    expect(pickUrlKeyByTitle(tees, "BAPE College Tee SS25 Navy").urlKey).toBe("bape-college-tee-ss25-navy");
  });
});
