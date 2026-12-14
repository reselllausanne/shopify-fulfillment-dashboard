import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, pickReturnsToAccept } from "@/shopify/returns/autoAccept";

const now = new Date("2026-12-14T12:00:00Z");
const req = (returnId: string, createdAt: string | null, extra: Partial<{ alreadyTracked: boolean; status: string }> = {}) => ({
  returnId,
  createdAt,
  alreadyTracked: false,
  status: "REQUESTED",
  ...extra,
});

describe("pickReturnsToAccept", () => {
  it("accepts recent requests not yet in our base", () => {
    const r = pickReturnsToAccept([req("a", "2026-12-14T08:00:00Z"), req("b", "2026-12-02T08:00:00Z")], now, 30, new Map());
    expect(r).toEqual({ accept: ["a", "b"], tooOld: [] });
  });

  it("leaves requests older than the window, or without a date, to a person", () => {
    const r = pickReturnsToAccept([req("old", "2026-07-31T08:00:00Z"), req("nodate", null)], now, 30, new Map());
    expect(r).toEqual({ accept: [], tooOld: ["old", "nodate"] });
  });

  it("skips tracked, non-requested and given-up returns", () => {
    const r = pickReturnsToAccept(
      [
        req("tracked", "2026-12-14T08:00:00Z", { alreadyTracked: true }),
        req("open", "2026-12-14T08:00:00Z", { status: "OPEN" }),
        req("failing", "2026-12-14T08:00:00Z"),
        req("retry", "2026-12-14T08:00:00Z"),
      ],
      now,
      30,
      new Map([["failing", MAX_ATTEMPTS], ["retry", MAX_ATTEMPTS - 1]])
    );
    expect(r).toEqual({ accept: ["retry"], tooOld: [] });
  });
});
