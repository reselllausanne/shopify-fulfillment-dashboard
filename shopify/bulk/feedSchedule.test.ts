import { describe, expect, it } from "vitest";
import { afterPass, nextPass, silentHours, type FeedState } from "./feedSchedule";

const cfg = { verifyHourUtc: 22, minWindowHours: 2 };
const at = (s: string) => Date.parse(s);
const done: FeedState = { lastDriftAt: "2026-12-30T06:20:00Z", lastVerifyDate: "2026-12-29" };

describe("the passes of the shop feed", () => {
  it("a failed pass is not a pass done: the next one covers the whole gap (2026-12-30)", () => {
    const pass = nextPass(done, at("2026-12-30T06:35:00Z"), cfg);
    expect(pass).toEqual({ kind: "drift", windowHours: 2 });
    const failed = afterPass(done, pass, { ok: false, result: "exit 1", startedAt: at("2026-12-30T06:35:00Z"), endedAt: at("2026-12-30T06:37:00Z") });
    expect(failed.lastDriftAt).toBe(done.lastDriftAt);
    expect(nextPass(failed, at("2026-12-30T09:00:00Z"), cfg)).toEqual({ kind: "drift", windowHours: 4 });
    const ok = afterPass(failed, pass, { ok: true, result: "RESUME", startedAt: at("2026-12-30T09:00:00Z"), endedAt: at("2026-12-30T09:15:00Z") });
    expect(ok.lastDriftAt).toBe("2026-12-30T09:00:00.000Z");
  });

  it("rings when nothing has worked for two hours, not after one failure nor during the night's check", () => {
    const failed = { ...done, lastFailAt: "2026-12-30T08:36:00Z" };
    expect(silentHours(failed, at("2026-12-30T08:40:00Z"))).toBe(2);
    expect(silentHours({ ...done, lastFailAt: "2026-12-30T06:37:00Z" }, at("2026-12-30T06:40:00Z"))).toBeNull();
    expect(silentHours(done, at("2026-12-30T11:00:00Z"))).toBeNull();
  });

  it("runs the check once a night, again the same night when a deploy or an error cut it, never by day", () => {
    const night = nextPass(done, at("2026-12-30T22:03:00Z"), cfg);
    expect(night).toEqual({ kind: "verify", night: "2026-12-30" });
    expect(nextPass(done, at("2026-12-31T01:00:00Z"), cfg)).toEqual({ kind: "verify", night: "2026-12-30" });
    expect(nextPass(done, at("2026-12-31T09:00:00Z"), cfg).kind).toBe("drift");
    const failed = afterPass(done, night, { ok: false, result: "exit 1", startedAt: at("2026-12-30T22:03:00Z"), endedAt: at("2026-12-30T22:30:00Z") });
    expect(nextPass(failed, at("2026-12-30T22:40:00Z"), cfg).kind).toBe("drift");
    expect(nextPass(failed, at("2026-12-30T23:40:00Z"), cfg).kind).toBe("verify");
    const ok = afterPass(failed, night, { ok: true, result: "RESUME", startedAt: 0, endedAt: 0 });
    expect(nextPass(ok, at("2026-12-31T01:00:00Z"), cfg).kind).toBe("drift");
  });
});
