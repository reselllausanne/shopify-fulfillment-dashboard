import { describe, expect, it } from "vitest";
import { isDue, nextBusinessDay, nextPeriodStart, periodStart, zurichDayEnd, zurichDayStart, zurichMidnight, zurichYear } from "../schedule";

// Wednesday 2026-12-09 15:00 Zurich = 14:00 UTC. ISO week 50 of 2026; week index from 1970-01-05 is even or odd below.
const wed = new Date("2026-12-09T14:00:00Z");

describe("payout periods (Europe/Zurich)", () => {
  it("weekly: the period starts on Monday 00:00 local time", () => {
    expect(periodStart("WEEKLY", wed).toISOString()).toBe("2026-12-06T23:00:00.000Z"); // Mon 7 Dec 00:00 CET
    expect(nextPeriodStart("WEEKLY", wed).toISOString()).toBe("2026-12-13T23:00:00.000Z");
  });

  it("biweekly: every second Monday, never two periods in a row", () => {
    const start = periodStart("BIWEEKLY", wed);
    const next = nextPeriodStart("BIWEEKLY", wed);
    expect(next.getTime() - start.getTime()).toBe(14 * 86_400_000);
    // the Monday of the other week belongs to the same period as its neighbour
    const nextWeek = new Date(wed.getTime() + 7 * 86_400_000);
    const sameOrNext = [start.getTime(), next.getTime()];
    expect(sameOrNext).toContain(periodStart("BIWEEKLY", nextWeek).getTime());
    expect(periodStart("BIWEEKLY", start).getTime()).toBe(start.getTime());
    expect(periodStart("BIWEEKLY", new Date(next.getTime() - 1)).getTime()).toBe(start.getTime());
    expect(periodStart("BIWEEKLY", next).getTime()).toBe(next.getTime());
  });

  it("monthly: the 1st at 00:00 local time, across the year end", () => {
    expect(periodStart("MONTHLY", wed).toISOString()).toBe("2026-11-30T23:00:00.000Z");
    expect(nextPeriodStart("MONTHLY", wed).toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(nextPeriodStart("MONTHLY", new Date("2026-12-31T22:30:00Z")).toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(nextPeriodStart("MONTHLY", new Date("2027-01-15T10:00:00Z")).toISOString()).toBe("2027-01-31T23:00:00.000Z");
  });

  it("handles the summer time change", () => {
    // Monday 2026-03-30 00:00 is CEST (UTC+2): 2026-03-29T22:00Z.
    expect(periodStart("WEEKLY", new Date("2026-04-01T10:00:00Z")).toISOString()).toBe("2026-03-29T22:00:00.000Z");
    expect(zurichMidnight(2026, 3, 29).toISOString()).toBe("2026-03-28T23:00:00.000Z");
  });

  it("is due when no payout was made since the current period began", () => {
    const start = periodStart("WEEKLY", wed);
    expect(isDue("WEEKLY", null, wed)).toBe(true);
    expect(isDue("WEEKLY", new Date(start.getTime() - 1), wed)).toBe(true);
    expect(isDue("WEEKLY", new Date(start.getTime() + 1), wed)).toBe(false);
    expect(isDue("MONTHLY", new Date("2026-12-02T10:00:00Z"), wed)).toBe(false);
    expect(isDue("MONTHLY", new Date("2026-11-20T10:00:00Z"), wed)).toBe(true);
  });

  it("asks the bank for the next working day", () => {
    expect(nextBusinessDay(new Date("2026-12-10T10:00:00Z"))).toBe("2026-12-11"); // Thursday -> Friday
    expect(nextBusinessDay(new Date("2026-12-11T10:00:00Z"))).toBe("2026-12-14"); // Friday -> Monday
    expect(nextBusinessDay(new Date("2026-12-12T10:00:00Z"))).toBe("2026-12-14"); // Saturday -> Monday
  });

  it("reads a day as a range in local time", () => {
    expect(zurichDayStart("2026-12-10")?.toISOString()).toBe("2026-12-09T23:00:00.000Z");
    expect(zurichDayEnd("2026-12-10")?.toISOString()).toBe("2026-12-10T23:00:00.000Z");
    expect(zurichDayStart("2026-02-30")).toBeNull();
    expect(zurichDayStart("nope")).toBeNull();
    expect(zurichYear(new Date("2026-12-31T23:30:00Z"))).toBe(2027); // already 1 Jan in Zurich
  });
});
