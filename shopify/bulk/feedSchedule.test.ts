import { describe, expect, it } from "vitest";
import { afterPass, LINKS_VERSION, nextPass, silentHours, type FeedState } from "./feedSchedule";

const cfg = { verifyHourUtc: 22, minWindowHours: 2 };
const at = (s: string) => Date.parse(s);
const done: FeedState = { lastDriftAt: "2026-12-30T06:20:00Z", lastVerifyDate: "2026-12-29", links: LINKS_VERSION };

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

  it("pairs every size at once when the way of pairing changed, whatever the hour, then only at night", () => {
    const old = { ...done, links: undefined };
    const pass = nextPass(old, at("2026-12-30T10:00:00Z"), cfg);
    expect(pass).toEqual({ kind: "verify", night: "2026-12-29" });
    const ok = afterPass(old, pass, { ok: true, result: "RESUME", startedAt: 0, endedAt: 0 });
    expect(nextPass(ok, at("2026-12-30T12:00:00Z"), cfg).kind).toBe("drift");
    expect(nextPass(ok, at("2026-12-30T22:05:00Z"), cfg).kind).toBe("verify");
  });

  it("lets one short pass through after a full check cut by a deploy, then starts it again", () => {
    const at = (h: number) => Date.parse("2026-12-30T10:00:00Z") + h * 3_600_000;
    const cfg = { verifyHourUtc: 22, minWindowHours: 2 };
    const cut = { lastDriftAt: new Date(at(-1)).toISOString(), verifyStartedAt: new Date(at(0)).toISOString() };
    const short = nextPass(cut, at(0.2), cfg);
    expect(short.kind).toBe("drift");
    const after = afterPass(cut, short, { ok: true, result: "", startedAt: at(0.2), endedAt: at(0.4) });
    const full = nextPass(after, at(0.5), cfg);
    expect(full.kind).toBe("verify");
    expect(afterPass(after, full, { ok: true, result: "", startedAt: at(0.5), endedAt: at(1.2) })).toMatchObject({ links: LINKS_VERSION });
    expect(afterPass(after, full, { ok: true, result: "", startedAt: at(0.5), endedAt: at(1.2) }).verifyStartedAt).toBeUndefined();
  });
});
