import { describe, expect, it } from "vitest";
import { arrivalChanges, arrivalDays, eolnEligible, flag } from "./followUpRules";

const h = 3_600_000;
const now = new Date("2026-12-15T12:00:00Z");
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * h);

describe("eolnEligible", () => {
  it("needs an unbroken run of unbuyable verdicts, at least two, old enough", () => {
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(50) }], now, 48 * h)).toBe(true);
    expect(eolnEligible([{ status: "too_expensive", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(30) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(60) }], now, 48 * h)).toBe(false);
  });
  it("stops at a verdict that is not unbuyable: a buy, a hold or a review resets the clock", () => {
    expect(eolnEligible([{ status: "no_sellers", decidedAt: at(1) }, { status: "retry", decidedAt: at(10) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "held", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([{ status: "needs_review", decidedAt: at(1) }, { status: "no_sellers", decidedAt: at(70) }], now, 48 * h)).toBe(false);
    expect(eolnEligible([], now, 48 * h)).toBe(false);
  });
});

describe("ORDR date updates", () => {
  it("keys by GTIN-14, drops past dates and reports only what changed", () => {
    const next = arrivalDays(
      { "195751853606": { start: new Date("2026-12-20"), end: new Date("2026-12-22") }, "00000000000001": { start: new Date("2026-12-01"), end: new Date("2026-12-10") } },
      now
    );
    expect(next).toEqual({ "00195751853606": "2026-12-22" });
    expect(arrivalChanges(null, next)).toEqual([{ gtin: "00195751853606", from: null, to: "2026-12-22" }]);
    expect(arrivalChanges({ "00195751853606": "2026-12-22" }, next)).toEqual([]);
    expect(arrivalChanges({ "00195751853606": "2026-12-19" }, next)).toEqual([{ gtin: "00195751853606", from: "2026-12-19", to: "2026-12-22" }]);
  });
});

describe("flags", () => {
  it("defaults as documented and reads 0/false/off as off", () => {
    expect(flag("X", true, {})).toBe(true);
    expect(flag("X", false, {})).toBe(false);
    expect(flag("X", true, { X: "0" })).toBe(false);
    expect(flag("X", false, { X: "1" })).toBe(true);
    expect(flag("X", true, { X: "off" })).toBe(false);
  });
});
