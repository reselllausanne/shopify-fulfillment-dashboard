import { describe, expect, it } from "vitest";
import { decimalToRappen, formatChf, fractionToBp, percentOf, rappenToDecimal, sumRappen, toRappen } from "../money";

describe("money (integer rappen)", () => {
  it("reads decimals as text, without floats", () => {
    expect(decimalToRappen("12.50")).toBe(1250);
    expect(decimalToRappen("12,5")).toBe(1250);
    expect(decimalToRappen("0.1")).toBe(10);
    expect(decimalToRappen("-3")).toBe(-300);
    expect(decimalToRappen("19.99")).toBe(1999);
    expect(decimalToRappen("1.005")).toBe(101); // half up on the text
    expect(decimalToRappen("abc")).toBeNull();
    expect(decimalToRappen(null)).toBeNull();
    expect(decimalToRappen("")).toBeNull();
  });

  it("converts a fraction to basis points", () => {
    expect(fractionToBp("0.1500")).toBe(1500);
    expect(fractionToBp("0.1")).toBe(1000);
    expect(fractionToBp("1")).toBe(10000);
    expect(fractionToBp(null)).toBeNull();
    expect(fractionToBp("x")).toBeNull();
  });

  it("takes a percentage on integers, rounding half up", () => {
    expect(percentOf(15000, 1500)).toBe(2250);
    expect(percentOf(999, 1000)).toBe(100); // 99.9 -> 100
    expect(percentOf(995, 1000)).toBe(100); // 99.5 -> 100 (half up)
    expect(percentOf(994, 1000)).toBe(99);
    expect(percentOf(0, 1000)).toBe(0);
    expect(percentOf(-1000, 1000)).toBe(-100);
  });

  it("prints amounts with two decimals", () => {
    expect(rappenToDecimal(5)).toBe("0.05");
    expect(rappenToDecimal(12345)).toBe("123.45");
    expect(rappenToDecimal(-250)).toBe("-2.50");
    expect(formatChf(123456)).toBe("1’234.56");
    expect(formatChf(-5)).toBe("-0.05");
  });

  it("never leaves the safe integer range", () => {
    expect(sumRappen([1, 2, 3])).toBe(6);
    expect(() => sumRappen([Number.MAX_SAFE_INTEGER, 5])).toThrow();
    expect(() => toRappen("1.5")).toThrow();
    expect(toRappen(BigInt(1250))).toBe(1250);
    expect(toRappen("1250")).toBe(1250);
  });
});
