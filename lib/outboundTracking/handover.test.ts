import { describe, expect, it } from "vitest";
import { businessDaysSince } from "@/lib/lostParcel/stuck";
import { minutesUntilDeadline, numberVariants, parcelKeyOf, zurichStartOfDay } from "@/lib/departure";
import { carrierHasParcel, judgeHandover } from "./rules";

const d = (s: string) => new Date(s);
const row = (o: Partial<Parameters<typeof judgeHandover>[0]> = {}) => ({ handedOverAt: null, firstCarrierScanAt: null, notPostedTaskId: null, status: null, ...o });

describe("departure scan: what a carrier reading means", () => {
  it("NOT_YET_SENT or nothing means the carrier never touched the parcel", () => {
    expect(carrierHasParcel(null)).toBe(false);
    expect(carrierHasParcel("NOT_YET_SENT")).toBe(false);
    expect(carrierHasParcel("not_yet_sent")).toBe(false);
    expect(carrierHasParcel("ON_GOING_DELIVERY")).toBe(true);
    expect(carrierHasParcel("DELIVERED")).toBe(true);
  });

  it("learns the first carrier scan once", () => {
    const now = d("2026-12-18T10:00:00Z");
    const first = judgeHandover(row(), { status: "ON_GOING_DELIVERY", lastEventAt: d("2026-12-18T07:12:00Z") }, now, businessDaysSince);
    expect(first.firstCarrierScanAt).toEqual(d("2026-12-18T07:12:00Z"));
    const again = judgeHandover(row({ firstCarrierScanAt: d("2026-12-18T07:12:00Z") }), { status: "DELIVERED", lastEventAt: d("2026-12-19T09:00:00Z") }, now, businessDaysSince);
    expect(again.firstCarrierScanAt).toBeNull();
    // No event time in the reading: the pass time stands in.
    expect(judgeHandover(row(), { status: "ON_GOING_DELIVERY", lastEventAt: null }, now, businessDaysSince).firstCarrierScanAt).toEqual(now);
  });

  it("never opens a task for a parcel we did not scan out (the old screen's parcels)", () => {
    const j = judgeHandover(row(), { status: "NOT_YET_SENT", lastEventAt: null }, d("2026-12-30T10:00:00Z"), businessDaysSince);
    expect(j.openNotPosted).toBe(false);
    expect(j.businessDays).toBe(0);
  });

  it("opens the task after three business days without a carrier scan, once", () => {
    // Handed over Thursday 17.12; Friday 18, Monday 21, Tuesday 22 = 3 business days.
    const handed = d("2026-12-17T14:30:00Z");
    expect(judgeHandover(row({ handedOverAt: handed }), { status: "NOT_YET_SENT", lastEventAt: null }, d("2026-12-21T10:00:00Z"), businessDaysSince).openNotPosted).toBe(false);
    const due = judgeHandover(row({ handedOverAt: handed }), { status: "NOT_YET_SENT", lastEventAt: null }, d("2026-12-22T10:00:00Z"), businessDaysSince);
    expect(due.openNotPosted).toBe(true);
    expect(due.businessDays).toBe(3);
    expect(judgeHandover(row({ handedOverAt: handed, notPostedTaskId: "t1" }), { status: null, lastEventAt: null }, d("2026-12-23T10:00:00Z"), businessDaysSince).openNotPosted).toBe(false);
  });

  it("closes the task when the carrier finally scans the parcel", () => {
    const j = judgeHandover(row({ handedOverAt: d("2026-12-17T14:30:00Z"), notPostedTaskId: "t1" }), { status: "ON_GOING_DELIVERY", lastEventAt: d("2026-12-23T06:00:00Z") }, d("2026-12-23T10:00:00Z"), businessDaysSince);
    expect(j.closeNotPosted).toBe(true);
    expect(j.openNotPosted).toBe(false);
    expect(j.firstCarrierScanAt).toEqual(d("2026-12-23T06:00:00Z"));
  });
});

describe("departure scan: numbers and the clock", () => {
  it("knows every spelling of a Swiss Post number", () => {
    const v = numberVariants("99.00.123456.12345678");
    expect(v).toContain("990012345612345678");
    expect(v).toContain("99.00.123456.12345678");
    expect(parcelKeyOf("99.00.123456.12345678")).toBe("990012345612345678");
    expect(parcelKeyOf("RL123456789CH")).toBe("RL123456789CH");
  });

  it("counts the minutes to 16:00 Zurich", () => {
    // 14:30 Zurich in winter = 13:30 UTC.
    expect(minutesUntilDeadline(d("2026-12-18T13:30:00Z"))).toBe(90);
    expect(minutesUntilDeadline(d("2026-12-18T15:10:00Z"))).toBe(-10);
    // Summer: 14:30 Zurich = 12:30 UTC.
    expect(minutesUntilDeadline(d("2026-07-01T12:30:00Z"))).toBe(90);
  });

  it("finds Zurich midnight in winter and in summer", () => {
    expect(zurichStartOfDay(d("2026-12-18T13:30:00Z")).toISOString()).toBe("2026-12-17T23:00:00.000Z");
    expect(zurichStartOfDay(d("2026-07-01T12:30:00Z")).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    // Just after midnight Zurich still belongs to the new day.
    expect(zurichStartOfDay(d("2026-12-17T23:30:00Z")).toISOString()).toBe("2026-12-17T23:00:00.000Z");
  });
});
