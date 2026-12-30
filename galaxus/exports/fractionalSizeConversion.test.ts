import { describe, expect, it } from "vitest";
import { cleanNerShoeSize, convertFractionalEuSizeForGalaxus } from "@/galaxus/exports/sizeSpecifications";

describe("convertFractionalEuSizeForGalaxus", () => {
  it.each(["30", "33", "35", "36", "37", "38", "41", "45"])("keeps %s 1/2 as the same size", (whole) => {
    expect(convertFractionalEuSizeForGalaxus(`${whole} 1/2`)).toBe(`${whole}.5`);
  });

  it.each([
    ["36 2/3", "36.5"],
    ["38 2/3", "38.5"],
    ["40 2/3", "40.5"],
    ["42 2/3", "42.5"],
  ])("converts adult adidas size %s to %s", (input, expected) => {
    expect(convertFractionalEuSizeForGalaxus(input)).toBe(expected);
  });

  it.each(["28 2/3", "30 2/3", "31 2/3"])("never shrinks the kids size %s", (input) => {
    expect(convertFractionalEuSizeForGalaxus(input)).toBe(`${input.split(" ")[0]}.5`);
  });

  it("leaves other labels untouched", () => {
    expect(convertFractionalEuSizeForGalaxus("42.5")).toBe("42.5");
    expect(convertFractionalEuSizeForGalaxus("M")).toBe("M");
  });
});

describe("cleanNerShoeSize: sizes the shops write their own way", () => {
  it.each([
    ["WIDE41", "41"],
    ["W43WIDE", "43"],
    ["462/3(12)", "46 2/3"],
    ["3 3/34", "33-34"],
    ["38Y", "38"],
    ["42.5", "42.5"],
  ])("%s -> %s", (raw, expected) => expect(cleanNerShoeSize(raw)).toBe(expected));
});
