import { expect, it } from "vitest";
import { lastListsReady, readAgainBefore } from "./goatSchedule";

const at = (s: string) => new Date(s);
it("the lists of the day are complete at 06:00 UTC", () => {
  expect(lastListsReady(at("2026-12-28T05:59:00Z"))).toEqual(at("2026-12-27T06:00:00Z"));
  expect(lastListsReady(at("2026-12-28T06:00:00Z"))).toEqual(at("2026-12-28T06:00:00Z"));
});
it("a size on sale is read once a day, the rest every third day", () => {
  const now = at("2026-12-28T08:00:00Z");
  expect(readAgainBefore(now, true)).toEqual(at("2026-12-28T06:00:00Z"));
  expect(readAgainBefore(now, false)).toEqual(at("2026-12-26T06:00:00Z"));
});
