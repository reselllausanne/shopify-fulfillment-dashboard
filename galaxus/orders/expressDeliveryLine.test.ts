import { describe, expect, it } from "vitest";
import { isGalaxusLineExpress, isShortGalaxusPromise } from "@/galaxus/orders/expressDelivery";

describe("isShortGalaxusPromise", () => {
  it("2 business days is express, 3 is not", () => {
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-10")).toBe(true); // Wed → Thu
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-11")).toBe(true); // Wed → Fri
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-14")).toBe(false); // Wed → Mon (3)
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-29")).toBe(false);
  });
  it("a weekend does not count", () => {
    expect(isShortGalaxusPromise("2026-12-11", "2026-12-15")).toBe(true); // Fri → Tue
    expect(isShortGalaxusPromise("2026-12-11", "2026-12-16")).toBe(false); // Fri → Wed
  });
  it("same day counts, missing or past dates do not", () => {
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-09")).toBe(true);
    expect(isShortGalaxusPromise("2026-12-09", null)).toBe(false);
    expect(isShortGalaxusPromise("2026-12-09", "2026-12-08")).toBe(false);
  });
});

describe("isGalaxusLineExpress", () => {
  it("judges each line by its own promised date", () => {
    expect(isGalaxusLineExpress(true, "2026-12-09", "2026-12-10")).toBe(true); // the backpack
    expect(isGalaxusLineExpress(true, "2026-12-09", "2026-12-29")).toBe(false); // the UGG of the same order
  });
  it("falls back to the order flag only without a date", () => {
    expect(isGalaxusLineExpress(true, "2026-12-09", null)).toBe(true);
    expect(isGalaxusLineExpress(false, "2026-12-09", "2026-12-10")).toBe(false);
  });
});
