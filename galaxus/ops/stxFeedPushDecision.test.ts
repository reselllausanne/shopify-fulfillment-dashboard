import { describe, expect, it } from "vitest";
import { decideStxFeedPush, stxPushMinIntervalMs } from "./stxFeedPushDecision";

const H = 3_600_000;
const now = Date.parse("2026-12-07T12:00:00Z");

describe("decideStxFeedPush", () => {
  it("pushes when no run happened within the interval", () => {
    expect(decideStxFeedPush({ lastRunStartedAt: null, pendingTriggers: 0, now, minIntervalMs: 2 * H })).toEqual({ push: true, reason: "no_recent_run" });
    expect(decideStxFeedPush({ lastRunStartedAt: new Date(now - 3 * H), pendingTriggers: 0, now, minIntervalMs: 2 * H }).push).toBe(true);
  });

  it("waits for the rest of the interval after a recent run, active or finished", () => {
    const d = decideStxFeedPush({ lastRunStartedAt: new Date(now - 30 * 60_000).toISOString(), pendingTriggers: 0, now, minIntervalMs: 2 * H });
    expect(d).toEqual({ push: false, reason: "recent_run", waitMs: 90 * 60_000 });
  });

  it("never enqueues behind a pending trigger", () => {
    expect(decideStxFeedPush({ lastRunStartedAt: new Date(now - 5 * H), pendingTriggers: 1, now, minIntervalMs: 2 * H })).toEqual({ push: false, reason: "pending_trigger", waitMs: 0 });
  });

  it("interval 0 restores the old behaviour", () => {
    expect(decideStxFeedPush({ lastRunStartedAt: new Date(now - 1000), pendingTriggers: 0, now, minIntervalMs: 0 })).toEqual({ push: true, reason: "interval_off" });
    const env = (v?: string) => ({ GALAXUS_STX_PUSH_MIN_INTERVAL_MIN: v }) as unknown as NodeJS.ProcessEnv;
    expect(stxPushMinIntervalMs(env("0"))).toBe(0);
    expect(stxPushMinIntervalMs(env("x"))).toBe(120 * 60_000);
    expect(stxPushMinIntervalMs(env())).toBe(120 * 60_000);
  });

  it("a clock in the future counts as no recent run", () => {
    expect(decideStxFeedPush({ lastRunStartedAt: new Date(now + H), pendingTriggers: 0, now, minIntervalMs: 2 * H }).push).toBe(true);
  });
});
