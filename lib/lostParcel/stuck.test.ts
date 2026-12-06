import { describe, expect, it } from "vitest";
import { businessDaysSince, isStuck, lastEventAt } from "./stuck";

const d = (s: string) => new Date(s);

describe("businessDaysSince", () => {
  it("skips weekends", () => {
    // Fri 2026-12-04 -> Mon 2026-12-07 = 1 business day
    expect(businessDaysSince(d("2026-12-04T10:00:00Z"), d("2026-12-07T10:00:00Z"))).toBe(1);
    expect(businessDaysSince(d("2026-12-04T10:00:00Z"), d("2026-12-09T10:00:00Z"))).toBe(3);
  });
  it("is 0 on the same day or in the past", () => {
    expect(businessDaysSince(d("2026-12-07T08:00:00Z"), d("2026-12-07T20:00:00Z"))).toBe(0);
    expect(businessDaysSince(d("2026-12-08T08:00:00Z"), d("2026-12-07T20:00:00Z"))).toBe(0);
  });
});

describe("isStuck", () => {
  const now = d("2026-12-10T10:00:00Z"); // Thursday
  it("flags a parcel unmoved for 2 business days", () => {
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-08T09:00:00Z"), now })).toBe(true);
  });
  it("does not flag one business day", () => {
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-09T09:00:00Z"), now })).toBe(false);
  });
  it("does not count the weekend", () => {
    // Fri 12-04 -> Mon 12-07 is 1 business day
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-04T09:00:00Z"), now: d("2026-12-07T10:00:00Z") })).toBe(false);
  });
  it("ignores delivered / returned / pickup", () => {
    for (const status of ["DELIVERED", "RETURNED", "WAITING_FOR_PICKUP"]) {
      expect(isStuck({ status, lastMoveAt: d("2026-11-01T00:00:00Z"), now })).toBe(false);
    }
  });
});

describe("lastEventAt", () => {
  it("picks the newest timestamp", () => {
    const at = lastEventAt({ events: [{ timestamp: "2026-12-01T10:00:00Z" }, { timestamp: "2026-12-03T10:00:00Z" }, {}] });
    expect(at?.toISOString()).toBe("2026-12-03T10:00:00.000Z");
  });
  it("returns null without events", () => {
    expect(lastEventAt(null)).toBeNull();
    expect(lastEventAt({ events: [] })).toBeNull();
  });
});
