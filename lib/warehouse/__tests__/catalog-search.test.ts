import { describe, expect, it } from "vitest";
import { catalogSearchNeedles } from "../items";

describe("catalog style search", () => {
  it("treats a spaced or dashed style code as the compact code", () => {
    expect(catalogSearchNeedles("HQ 8716")).toEqual(["HQ 8716", "HQ8716"]);
    expect(catalogSearchNeedles("HQ-8716")).toEqual(["HQ-8716", "HQ8716"]);
    expect(catalogSearchNeedles("HQ8716")).toEqual(["HQ8716"]);
    expect(catalogSearchNeedles("ab")).toEqual([]);
  });
});
