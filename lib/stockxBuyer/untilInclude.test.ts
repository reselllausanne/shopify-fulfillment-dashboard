import { describe, expect, it } from "vitest";
import { parseUntilInclude } from "@/lib/stockxBuyer/untilInclude";

describe("until include", () => {
  it("keeps digit order ids and drops junk", () => {
    expect(parseUntilInclude("214156977, 210422089\nnope")).toEqual(["214156977", "210422089"]);
    expect(parseUntilInclude("214156977,214156977")).toEqual(["214156977"]);
    expect(parseUntilInclude("")).toEqual([]);
  });
});
