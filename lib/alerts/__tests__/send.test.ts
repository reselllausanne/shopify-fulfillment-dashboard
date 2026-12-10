import { describe, expect, it, vi } from "vitest";
import { CFG, NOW, hAgo } from "./fixtures";
import { isQuietHours, planPushes, sendDigest, sendPushes, type PushItem, type SendDeps } from "../send";
import { alertKey, type Alert } from "../types";

const alert = (n: number, o: Partial<Alert> = {}): Alert => ({
  key: alertKey("TO_BUY", `u${n}`, o.level ?? 1),
  kind: "TO_BUY",
  level: 1,
  severity: "warn",
  express: false,
  orderRef: `#${n}`,
  text: `#${n} Dunk Low 42 : pas acheté depuis 30 h`,
  since: hAgo(30 + n),
  ...o,
});
const item = (a: Alert, escalated = false): PushItem => ({ alert: a, escalated });
const urgent = (n: number, o: Partial<Alert> = {}) => alert(n, { express: true, severity: "urgent", ...o });

/** Winter in Zurich is UTC+1, summer UTC+2. */
const at = (iso: string) => new Date(iso);

describe("quiet hours, 22:00-07:00 Europe/Zurich", () => {
  it("starts at 22:00 and ends at 07:00 local time in winter", () => {
    expect(isQuietHours(at("2026-12-10T20:59:00Z"), CFG)).toBe(false); // 21:59
    expect(isQuietHours(at("2026-12-10T21:00:00Z"), CFG)).toBe(true); // 22:00
    expect(isQuietHours(at("2026-12-10T23:30:00Z"), CFG)).toBe(true); // 00:30
    expect(isQuietHours(at("2026-12-11T05:59:00Z"), CFG)).toBe(true); // 06:59
    expect(isQuietHours(at("2026-12-11T06:00:00Z"), CFG)).toBe(false); // 07:00
    expect(isQuietHours(at("2026-12-10T12:00:00Z"), CFG)).toBe(false);
  });
  it("follows daylight saving time", () => {
    expect(isQuietHours(at("2026-07-01T19:59:00Z"), CFG)).toBe(false); // 21:59 in summer
    expect(isQuietHours(at("2026-07-01T20:00:00Z"), CFG)).toBe(true); // 22:00
    expect(isQuietHours(at("2026-07-02T04:59:00Z"), CFG)).toBe(true); // 06:59
    expect(isQuietHours(at("2026-07-02T05:00:00Z"), CFG)).toBe(false); // 07:00
  });
  it("is configurable, and off when start equals end", () => {
    expect(isQuietHours(at("2026-12-10T12:00:00Z"), { quietStartH: 12, quietEndH: 14 })).toBe(true); // 13:00
    expect(isQuietHours(at("2026-12-10T12:00:00Z"), { quietStartH: 5, quietEndH: 5 })).toBe(false);
  });
});

describe("planning the pushes", () => {
  it("rings urgent for express and for level 2, plain for the rest", () => {
    const plan = planPushes([item(alert(1)), item(urgent(2)), item(alert(3, { level: 2, severity: "urgent" }))], NOW, CFG);
    const byKey = Object.fromEntries(plan.messages.map((m) => [m.keys[0], m]));
    expect(byKey["TO_BUY:u1:1"].priority).toBe("default");
    expect(byKey["TO_BUY:u2:1"].priority).toBe("urgent");
    expect(byKey["TO_BUY:u3:2"].priority).toBe("urgent");
    expect(plan.held).toEqual([]);
  });
  it("sends the urgent ones first and marks an escalation", () => {
    const plan = planPushes([item(alert(1)), item(urgent(2), true)], NOW, CFG);
    expect(plan.messages.map((m) => m.keys[0])).toEqual(["TO_BUY:u2:1", "TO_BUY:u1:1"]);
    expect(plan.messages[0].title).toBe("Resell · retard (relance)");
    expect(plan.messages[1].title).toBe("Resell · à surveiller");
    expect(plan.messages[1].message).toBe("#1 Dunk Low 42 : pas acheté depuis 30 h");
  });
  it("makes at most 6 pushes, then one grouped push for the rest", () => {
    const items = Array.from({ length: 10 }, (_, i) => item(alert(i + 1)));
    const plan = planPushes(items, NOW, CFG);
    expect(plan.messages).toHaveLength(7);
    expect(plan.messages.slice(0, 6).every((m) => m.keys.length === 1)).toBe(true);
    const group = plan.messages[6];
    expect(group.keys).toHaveLength(4);
    expect(group.title).toBe("Resell · 4 autres alertes");
    expect(group.message.split("\n")).toHaveLength(4);
    expect(group.priority).toBe("default");
    expect(plan.messages.flatMap((m) => m.keys).sort()).toEqual(items.map((i) => i.alert.key).sort());
  });
  it("makes no grouped push when six or fewer", () => {
    expect(planPushes(Array.from({ length: 6 }, (_, i) => item(alert(i + 1))), NOW, CFG).messages).toHaveLength(6);
    expect(planPushes([], NOW, CFG).messages).toEqual([]);
  });
  it("makes the grouped push urgent when it hides an urgent alert", () => {
    const items = [...Array.from({ length: 6 }, (_, i) => item(urgent(i + 1))), item(urgent(7))];
    expect(planPushes(items, NOW, CFG).messages[6].priority).toBe("urgent");
    expect(planPushes(items, NOW, { ...CFG, maxPushPerTick: 2 }).messages).toHaveLength(3);
  });
  it("lets only urgent alerts through during quiet hours and holds the others", () => {
    const night = at("2026-12-10T23:30:00Z");
    const w = alert(1);
    const plan = planPushes([item(w), item(urgent(2)), item(alert(3, { level: 2, severity: "urgent" }))], night, CFG);
    expect(plan.messages.map((m) => m.keys[0]).sort()).toEqual(["TO_BUY:u2:1", "TO_BUY:u3:2"]);
    expect(plan.held).toEqual([w]);
    expect(planPushes([item(w)], night, CFG)).toEqual({ messages: [], held: [w] });
  });
  it("sends what was held at the first pass after the quiet hours", () => {
    const morning = at("2026-12-11T06:10:00Z"); // 07:10
    expect(planPushes([item(alert(1))], morning, CFG).messages).toHaveLength(1);
  });
});

describe("sending", () => {
  const deps = (ok: boolean[] = []): { deps: SendDeps; ntfy: ReturnType<typeof vi.fn>; email: ReturnType<typeof vi.fn> } => {
    const queue = [...ok];
    const ntfy = vi.fn(async () => (queue.length ? queue.shift()! : true));
    const email = vi.fn(async () => true);
    return { deps: { ntfy, email }, ntfy, email };
  };

  it("never passes a dedupeKey to ntfy (its 24 h memory would swallow escalations)", async () => {
    const { deps: d, ntfy } = deps();
    const plan = planPushes([item(alert(1)), item(urgent(2), true)], NOW, CFG);
    const r = await sendPushes(plan, d);
    expect(r).toEqual({ sentKeys: ["TO_BUY:u2:1", "TO_BUY:u1:1"], failed: false });
    expect(ntfy).toHaveBeenCalledTimes(2);
    for (const [msg] of ntfy.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(msg).not.toHaveProperty("dedupeKey");
      expect(msg).not.toHaveProperty("dedupeTtlMs");
      expect(Object.keys(msg).sort()).toEqual(["message", "priority", "tags", "title"]);
    }
  });
  it("stops at the first failed push and reports only what went out", async () => {
    const { deps: d, ntfy } = deps([true, false]);
    const plan = planPushes([item(alert(1)), item(alert(2)), item(alert(3))], NOW, CFG);
    const r = await sendPushes(plan, d);
    expect(r.failed).toBe(true);
    // The oldest goes first (u3), the second push fails, the third is not even tried.
    expect(r.sentKeys).toEqual(["TO_BUY:u3:1"]);
    expect(ntfy).toHaveBeenCalledTimes(2);
  });
  it("sends the digest by push and by mail", async () => {
    const { deps: d, ntfy, email } = deps();
    expect(await sendDigest("Resell 07:30 · 0 en retard · 0 à surveiller\nRien à signaler.\nSYSTEME : x", d)).toBe(true);
    expect(ntfy).toHaveBeenCalledWith(expect.objectContaining({ title: "Resell 07:30 · 0 en retard · 0 à surveiller", message: "Rien à signaler.\nSYSTEME : x", priority: "default" }));
    expect(email).toHaveBeenCalledWith("[Resell] Resell 07:30 · 0 en retard · 0 à surveiller", expect.stringContaining("SYSTEME"));
  });
  it("counts the digest as sent when one of the two channels got through", async () => {
    const onlyMail: SendDeps = { ntfy: async () => false, email: async () => true };
    const none: SendDeps = { ntfy: async () => false, email: async () => false };
    expect(await sendDigest("a\nb", onlyMail)).toBe(true);
    expect(await sendDigest("a\nb", none)).toBe(false);
  });
});
