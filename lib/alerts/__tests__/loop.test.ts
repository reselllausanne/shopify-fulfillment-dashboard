import { describe, expect, it, vi } from "vitest";
import { alertsTick, digestDue, type TickDeps } from "../loop";
import type { PushPlan } from "../send";
import { configFromEnv } from "../rules";
import type { SnapshotResult } from "../snapshot";
import { CFG, NOW, env, hAgo, mAgo, snap, unit } from "./fixtures";
import { alertKey, type OpenRow } from "../types";

const late = unit({ id: "late1", orderedAt: hAgo(30) }); // TO_BUY level 1
const later = unit({ id: "late2", orderedAt: hAgo(60) }); // TO_BUY level 2

function harness(o: { units?: ReturnType<typeof unit>[]; rows?: OpenRow[]; baselineDone?: boolean; partial?: boolean; now?: Date; pushOk?: boolean; digestSent?: string | null; digestOk?: boolean } = {}) {
  const calls = { saved: [] as string[][], replaced: [] as string[][], removed: [] as string[][], baseline: 0, pushed: [] as string[], digest: [] as string[], marked: [] as string[], heartbeat: [] as string[] };
  const result: SnapshotResult = { snapshot: snap({ units: o.units ?? [], partial: o.partial ?? false }), openRows: o.rows ?? [], baselineDone: o.baselineDone ?? true };
  const deps: TickDeps = {
    now: o.now ?? NOW,
    cfg: CFG,
    load: async () => result,
    saveSent: async (alerts, _now, replaced) => {
      calls.saved.push(alerts.map((a) => a.key));
      calls.replaced.push(replaced);
    },
    removeRows: async (keys) => {
      if (keys.length) calls.removed.push(keys);
    },
    markBaseline: async () => {
      calls.baseline += 1;
    },
    push: vi.fn(async (plan: PushPlan) => {
      if (o.pushOk === false) return { sentKeys: [], failed: true };
      const keys = plan.messages.flatMap((m) => m.keys);
      calls.pushed.push(...keys);
      return { sentKeys: keys, failed: false };
    }),
    digest: {
      lastSent: async () => o.digestSent ?? null,
      markSent: async (ymd) => {
        calls.marked.push(ymd);
      },
      send: async (text) => {
        calls.digest.push(text);
        return o.digestOk ?? true;
      },
    },
    writeHeartbeat: async (line) => {
      calls.heartbeat.push(line);
    },
  };
  return { deps, calls };
}

describe("the first pass is a silent baseline", () => {
  it("records what exists without pushing, then marks the baseline done", async () => {
    const { deps, calls } = harness({ units: [late, later], baselineDone: false });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ baseline: true, alerts: 2, sent: 0 });
    expect(deps.push).not.toHaveBeenCalled();
    expect(calls.saved).toEqual([[`TO_BUY:late2:2`, `TO_BUY:late1:1`]]);
    expect(calls.baseline).toBe(1);
    expect(calls.heartbeat[0]).toContain("baseline=true");
  });
  it("does not stay silent on the next pass", async () => {
    const { deps, calls } = harness({ units: [late], baselineDone: true });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ baseline: false, sent: 1 });
    expect(calls.pushed).toEqual(["TO_BUY:late1:1"]);
    expect(calls.baseline).toBe(0);
  });
});

describe("a normal pass", () => {
  it("pushes the new alert and remembers exactly what went out", async () => {
    const { deps, calls } = harness({ units: [late, later] });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ sent: 2, escalated: 0, resolved: 0, pushFailed: false });
    expect(calls.saved).toEqual([["TO_BUY:late2:2", "TO_BUY:late1:1"]]);
  });
  it("is quiet for an alert already sent", async () => {
    const { deps, calls } = harness({ units: [late], rows: [{ key: "TO_BUY:late1:1" }] });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ sent: 0, escalated: 0, resolved: 0 });
    expect(deps.push).toHaveBeenCalledWith({ messages: [], held: [] });
    expect(calls.saved).toEqual([[]]);
  });
  it("escalates, replacing the lower-level row", async () => {
    const { deps, calls } = harness({ units: [later], rows: [{ key: "TO_BUY:late2:1" }] });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ sent: 0, escalated: 1 });
    expect(calls.pushed).toEqual(["TO_BUY:late2:2"]);
    expect(calls.replaced).toEqual([["TO_BUY:late2:1"]]);
  });
  it("resolves what is no longer late", async () => {
    const { deps, calls } = harness({ units: [], rows: [{ key: "TO_BUY:gone:1" }] });
    const r = await alertsTick(deps);
    expect(r.resolved).toBe(1);
    expect(calls.removed).toEqual([["TO_BUY:gone:1"]]);
  });
  it("resolves nothing when a read failed", async () => {
    const { deps, calls } = harness({ units: [], rows: [{ key: "TO_BUY:gone:1" }], partial: true });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ resolved: 0, partial: true });
    expect(calls.removed).toEqual([]);
  });
  it("remembers nothing when the push failed, so the next pass tries again", async () => {
    const { deps, calls } = harness({ units: [late], pushOk: false });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ sent: 0, pushFailed: true });
    expect(calls.saved).toEqual([[]]);
  });
  it("holds a plain alert during the quiet hours, but rings an express one", async () => {
    const night = new Date("2026-12-10T23:30:00.000Z"); // 00:30 in Zurich
    const express = unit({ id: "x1", express: true, orderedAt: new Date(night.getTime() - 5 * 3_600_000) });
    const plain = unit({ id: "p1", orderedAt: new Date(night.getTime() - 30 * 3_600_000) });
    const { deps, calls } = harness({ units: [plain, express], now: night });
    const r = await alertsTick(deps);
    expect(r).toMatchObject({ sent: 1, held: 1 });
    expect(calls.pushed).toEqual([alertKey("TO_BUY", "x1", 1)]);
    expect(calls.saved).toEqual([[alertKey("TO_BUY", "x1", 1)]]);
  });
  it("writes the tick heartbeat line", async () => {
    const { deps, calls } = harness({ units: [late] });
    await alertsTick(deps);
    expect(calls.heartbeat).toHaveLength(1);
    expect(calls.heartbeat[0]).toMatch(/^2026-12-10T12:00:00\.000Z alerts=1 sent=1 /);
  });
});

describe("the morning digest", () => {
  const SEVEN_THIRTY = new Date("2026-12-10T06:30:00.000Z");
  it("is due from 07:30 Zurich, once a day, until 12:00", () => {
    const cfg = configFromEnv(env());
    expect(digestDue(new Date("2026-12-10T06:29:00.000Z"), cfg, null)).toBe(false);
    expect(digestDue(SEVEN_THIRTY, cfg, null)).toBe(true);
    expect(digestDue(new Date("2026-12-10T10:59:00.000Z"), cfg, null)).toBe(true); // 11:59
    expect(digestDue(new Date("2026-12-10T11:00:00.000Z"), cfg, null)).toBe(false); // 12:00
    expect(digestDue(SEVEN_THIRTY, cfg, "2026-12-10")).toBe(false);
    expect(digestDue(SEVEN_THIRTY, cfg, "2026-12-09")).toBe(true);
  });
  it("is sent even when empty, and marked for the day", async () => {
    const { deps, calls } = harness({ units: [], now: SEVEN_THIRTY });
    const r = await alertsTick(deps);
    expect(r.digest).toBe("sent");
    expect(calls.digest).toHaveLength(1);
    expect(calls.digest[0].split("\n")[0]).toBe("Resell 07:30 · 0 en retard · 0 à surveiller");
    expect(calls.marked).toEqual(["2026-12-10"]);
  });
  it("is not marked when no channel got it, so the next pass tries again", async () => {
    const { deps, calls } = harness({ now: SEVEN_THIRTY, digestOk: false });
    expect((await alertsTick(deps)).digest).toBe("failed");
    expect(calls.marked).toEqual([]);
  });
  it("is not sent twice the same day, nor outside its hours", async () => {
    expect((await alertsTick(harness({ now: SEVEN_THIRTY, digestSent: "2026-12-10" }).deps)).digest).toBe("not-due");
    expect((await alertsTick(harness({ now: mAgo(0) }).deps)).digest).toBe("not-due");
  });
  it("lists the alerts of the moment, not only the new ones", async () => {
    const { deps, calls } = harness({ units: [late], rows: [{ key: "TO_BUY:late1:1" }], now: SEVEN_THIRTY });
    await alertsTick(deps);
    expect(calls.digest[0]).toContain("1 à surveiller");
    expect(calls.digest[0]).toContain("#8123 Dunk Low 42");
  });
});
