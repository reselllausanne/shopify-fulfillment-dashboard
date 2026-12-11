import { describe, expect, it } from "vitest";
import {
  LOST_PARCEL_BUSINESS_DAYS,
  TRACKING_STOP_DAYS,
  businessDaysSince,
  compactTracking,
  easterSunday,
  isBusinessDay,
  isFinalStatus,
  isStuck,
  lastEvent,
  lastEventAt,
  lastNewsAt,
  lostParcelThreshold,
  swissPostTrackingLink,
  trackingStopDue,
  vaudHolidays,
} from "./stuck";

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
  it("counts days on the Zurich calendar, not UTC", () => {
    // 23:30 UTC on Monday is already Tuesday in Zurich: Tuesday -> Wednesday = 1.
    expect(businessDaysSince(d("2026-12-07T23:30:00Z"), d("2026-12-09T09:00:00Z"))).toBe(1);
  });
  it("skips the Vaud public holidays (Christmas, New Year, Berchtold)", () => {
    // Wed 2026-12-23 -> Mon 2026-12-28: Thu 24 counts, Fri 25 (Christmas) does not, Mon 28 counts.
    expect(businessDaysSince(d("2026-12-23T10:00:00Z"), d("2026-12-28T10:00:00Z"))).toBe(2);
    // Wed 2026-12-30 -> Mon 2027-01-04: Thu 31 counts, Fri 1 and Sat 2 do not, Mon 4 counts.
    expect(businessDaysSince(d("2026-12-30T10:00:00Z"), d("2027-01-04T10:00:00Z"))).toBe(2);
  });
});

describe("the Vaud calendar", () => {
  it("computes Easter", () => {
    expect(easterSunday(2024)).toBe("2024-03-31");
    expect(easterSunday(2025)).toBe("2025-04-20");
    expect(easterSunday(2026)).toBe("2026-04-05");
    expect(easterSunday(2027)).toBe("2027-03-28");
  });
  it("lists the nine Vaud public holidays of 2026", () => {
    expect([...vaudHolidays(2026)].sort()).toEqual([
      "2026-01-01",
      "2026-01-02",
      "2026-04-03",
      "2026-04-06",
      "2026-05-14",
      "2026-05-25",
      "2026-08-01",
      "2026-09-21",
      "2026-12-25",
    ]);
  });
  it("finds the Monday after the federal fast in other years", () => {
    expect(vaudHolidays(2025).has("2025-09-22")).toBe(true);
    expect(vaudHolidays(2027).has("2027-09-20")).toBe(true);
  });
  it("tells working days apart", () => {
    expect(isBusinessDay("2026-12-10")).toBe(true);
    expect(isBusinessDay("2026-12-12")).toBe(false);
    expect(isBusinessDay("2026-12-25")).toBe(false);
    expect(isBusinessDay("2026-12-26")).toBe(false);
    expect(isBusinessDay("2026-12-28")).toBe(true);
    expect(isBusinessDay("not a day")).toBe(false);
  });
});

describe("isStuck", () => {
  const now = d("2026-12-10T10:00:00Z"); // Thursday
  it("waits 3 business days by default", () => {
    expect(LOST_PARCEL_BUSINESS_DAYS).toBe(3);
    // Mon 12-07 -> Thu 12-10 = Tue, Wed, Thu
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-07T09:00:00Z"), now })).toBe(true);
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-08T09:00:00Z"), now })).toBe(false);
  });
  it("follows a configured threshold", () => {
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-08T09:00:00Z"), now, thresholdBusinessDays: 2 })).toBe(true);
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-09T09:00:00Z"), now, thresholdBusinessDays: 2 })).toBe(false);
  });
  it("does not count the weekend", () => {
    // Thu 12-03 -> Mon 12-07 = Fri, Mon = 2
    expect(isStuck({ status: "ON_GOING_DELIVERY", lastMoveAt: d("2026-12-03T09:00:00Z"), now: d("2026-12-07T10:00:00Z") })).toBe(false);
  });
  it("flags a parcel the carrier never scanned and one stuck in customs", () => {
    expect(isStuck({ status: "NOT_YET_SENT", lastMoveAt: d("2026-12-04T09:00:00Z"), now })).toBe(true);
    expect(isStuck({ status: "CUSTOMS", lastMoveAt: d("2026-12-04T09:00:00Z"), now })).toBe(true);
    expect(isStuck({ status: null, lastMoveAt: d("2026-12-04T09:00:00Z"), now })).toBe(true);
  });
  it("ignores delivered / returned / pickup", () => {
    for (const status of ["DELIVERED", "RETURNED", "WAITING_FOR_PICKUP", "delivered"]) {
      expect(isStuck({ status, lastMoveAt: d("2026-11-01T00:00:00Z"), now })).toBe(false);
    }
  });
});

describe("Swiss Post's fair use", () => {
  it("never asks again about a parcel delivered or returned; waiting for pickup is not the end", () => {
    for (const status of ["DELIVERED", "RETURNED", "delivered"]) expect(isFinalStatus(status)).toBe(true);
    for (const status of ["WAITING_FOR_PICKUP", "ON_GOING_DELIVERY", "CUSTOMS", "NOT_YET_SENT", "", null, undefined]) expect(isFinalStatus(status)).toBe(false);
  });

  it("dates the last news from the newest scan, a move seen after the alert, else the departure", () => {
    expect(lastNewsAt({ shippedAt: "2026-12-01T10:00:00.000Z", lastScanAt: "2026-12-02T10:00:00.000Z" })?.toISOString()).toBe("2026-12-02T10:00:00.000Z");
    expect(lastNewsAt({ shippedAt: "2026-12-01T10:00:00.000Z", lastScanAt: null, movedAt: "2026-12-05T08:00:00.000Z" })?.toISOString()).toBe("2026-12-05T08:00:00.000Z");
    // A scan before the departure (the label's pre-advice) is not news.
    expect(lastNewsAt({ shippedAt: d("2026-12-01T10:00:00Z"), lastScanAt: d("2026-12-01T08:00:00Z") })?.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(lastNewsAt({ shippedAt: "nope", lastScanAt: "nope" })).toBeNull();
  });

  it("stops asking after 10 days without news, to the hour", () => {
    expect(TRACKING_STOP_DAYS).toBe(10);
    const last = d("2026-11-30T10:00:00Z");
    expect(trackingStopDue(last, d("2026-12-10T09:59:00Z"))).toBe(false);
    expect(trackingStopDue(last, d("2026-12-10T10:00:00Z"))).toBe(true);
    expect(trackingStopDue(null, d("2026-12-10T10:00:00Z"))).toBe(false);
  });
});

describe("lostParcelThreshold", () => {
  it("reads LOST_PARCEL_BUSINESS_DAYS within 1..15, else 3", () => {
    expect(lostParcelThreshold({})).toBe(3);
    expect(lostParcelThreshold({ LOST_PARCEL_BUSINESS_DAYS: "2" })).toBe(2);
    expect(lostParcelThreshold({ LOST_PARCEL_BUSINESS_DAYS: "0" })).toBe(3);
    expect(lostParcelThreshold({ LOST_PARCEL_BUSINESS_DAYS: "abc" })).toBe(3);
    expect(lostParcelThreshold({ LOST_PARCEL_BUSINESS_DAYS: "40" })).toBe(3);
  });
});

describe("lastEvent", () => {
  it("picks the newest timestamp", () => {
    const at = lastEventAt({ events: [{ timestamp: "2026-12-01T10:00:00Z" }, { timestamp: "2026-12-03T10:00:00Z" }, {}] });
    expect(at?.toISOString()).toBe("2026-12-03T10:00:00.000Z");
  });
  it("returns null without events", () => {
    expect(lastEventAt(null)).toBeNull();
    expect(lastEventAt({ events: [] })).toBeNull();
    expect(lastEvent({ events: [{ title: "sans date" }] })).toBeNull();
  });
  it("keeps the carrier's words and the place of the newest event", () => {
    const ev = lastEvent([
      { timestamp: "2026-12-07T06:10:00+01:00", title: "Tri", location: { city: "Härkingen" } },
      { timestamp: "2026-12-08T07:30:00+01:00", title: "Arrivée au centre colis", location: { name: "Daillens Centre colis" } },
    ]);
    expect(ev?.at.toISOString()).toBe("2026-12-08T06:30:00.000Z");
    expect(ev?.text).toBe("Arrivée au centre colis (Daillens Centre colis)");
  });
});

describe("parcel numbers and links", () => {
  it("compacts the dotted and the plain form to one key", () => {
    expect(compactTracking("99.60.123456.12345678")).toBe("996012345612345678");
    expect(compactTracking(" 996012345612345678 ")).toBe("996012345612345678");
    expect(compactTracking(null)).toBe("");
  });
  it("links to the public Swiss Post tracking page", () => {
    expect(swissPostTrackingLink("99.60.123456.12345678")).toBe("https://www.post.ch/swisspost-tracking?formattedParcelCodes=996012345612345678");
  });
});
