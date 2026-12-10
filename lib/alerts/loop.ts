import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { ntfyConfig } from "@/lib/notify/ntfy";
import { bookTablesExist } from "@/lib/orderbook/book";
import { buildSystemStatus, renderDigest } from "./digest";
import { computeAlerts, configFromEnv, type AlertsConfig } from "./rules";
import { planPushes, sendDigest, sendPushes, type PushItem, type PushPlan } from "./send";
import { buildSnapshot, type SnapshotResult } from "./snapshot";
import { diffAlerts, markBaselineDone, removeRows, saveSent, supersededKeys } from "./state";
import { zurichParts } from "./time";
import type { Alert } from "./types";

/**
 * Pushes what is late or forgotten, by itself, from inside the background worker. No screen.
 *
 *   ALERTS=1                  switch it on (off by default: nothing starts on deploy)
 *   ALERTS_INTERVAL_MS        one pass every 10 min by default (never under 5 min)
 *   ALERTS_INITIAL_DELAY_MS   first pass after 2 min, to let the other loops write once
 *   NTFY_TOPIC / NTFY_SERVER / NTFY_TOKEN   where pushes go (see lib/notify/ntfy.ts)
 *   ALERTS_DIR                .data/alerts (tick.heartbeat, digest.last)
 *
 * The first pass ever (no baseline marker in the table) records the alerts that already exist without pushing
 * them: Théo gets the morning digest, not a wall of notifications. Thresholds: see rules.ts.
 */

export type TickDeps = {
  now: Date;
  cfg: AlertsConfig;
  load: () => Promise<SnapshotResult>;
  saveSent: (alerts: Alert[], now: Date, replaced: string[]) => Promise<void>;
  removeRows: (keys: string[]) => Promise<void>;
  markBaseline: (now: Date) => Promise<void>;
  push: (plan: PushPlan) => Promise<{ sentKeys: string[]; failed: boolean }>;
  digest: { lastSent: () => Promise<string | null>; markSent: (ymd: string) => Promise<void>; send: (text: string) => Promise<boolean> };
  writeHeartbeat: (line: string) => Promise<void>;
};

export type TickResult = {
  alerts: number;
  baseline: boolean;
  sent: number;
  escalated: number;
  resolved: number;
  held: number;
  pushFailed: boolean;
  partial: boolean;
  digest: "sent" | "failed" | "not-due";
};

/** The digest leaves at ALERTS_DIGEST_AT (07:30 Zurich) or at the first pass after it, until 4 h 30 later. */
export function digestDue(now: Date, cfg: Pick<AlertsConfig, "digestHour" | "digestMinute">, lastSentYmd: string | null): boolean {
  const z = zurichParts(now);
  if (lastSentYmd === z.ymd) return false;
  const minutes = z.hour * 60 + z.minute;
  const from = cfg.digestHour * 60 + cfg.digestMinute;
  return minutes >= from && minutes < from + 270;
}

/** One pass. Everything outside (database, ntfy, files) comes in through `deps`. */
export async function alertsTick(deps: TickDeps): Promise<TickResult> {
  const { now, cfg } = deps;
  const { snapshot, openRows, baselineDone } = await deps.load();
  const alerts = computeAlerts(snapshot, now, cfg);
  const diff = diffAlerts(alerts, openRows, snapshot.partial);
  const result: TickResult = { alerts: alerts.length, baseline: !baselineDone, sent: 0, escalated: 0, resolved: diff.resolve.length, held: 0, pushFailed: false, partial: snapshot.partial, digest: "not-due" };

  if (!baselineDone) {
    // First pass ever: what exists is recorded, not pushed.
    await deps.saveSent([...diff.send, ...diff.escalate], now, supersededKeys(diff.escalate, openRows));
    await deps.removeRows(diff.resolve);
    await deps.markBaseline(now);
  } else {
    const items: PushItem[] = [...diff.send.map((alert) => ({ alert, escalated: false })), ...diff.escalate.map((alert) => ({ alert, escalated: true }))];
    const plan = planPushes(items, now, cfg);
    const { sentKeys, failed } = await deps.push(plan);
    const done = new Set(sentKeys);
    const pushed = items.filter((i) => done.has(i.alert.key));
    // Only what really went out is remembered: a failed or held push is tried again at the next pass.
    await deps.saveSent(pushed.map((i) => i.alert), now, supersededKeys(pushed.filter((i) => i.escalated).map((i) => i.alert), openRows));
    await deps.removeRows(diff.resolve);
    result.sent = pushed.filter((i) => !i.escalated).length;
    result.escalated = pushed.filter((i) => i.escalated).length;
    result.held = plan.held.length;
    result.pushFailed = failed;
  }

  const ymd = zurichParts(now).ymd;
  if (digestDue(now, cfg, await deps.digest.lastSent())) {
    const text = renderDigest(alerts, buildSystemStatus(snapshot, now, cfg), now);
    const ok = await deps.digest.send(text);
    if (ok) await deps.digest.markSent(ymd);
    result.digest = ok ? "sent" : "failed";
  }

  await deps.writeHeartbeat(`${now.toISOString()} alerts=${result.alerts} sent=${result.sent} escalated=${result.escalated} resolved=${result.resolved} held=${result.held} partial=${result.partial} baseline=${result.baseline}\n`);
  return result;
}

const dataDir = () => process.env.ALERTS_DIR || path.join(process.cwd(), ".data", "alerts");

function realDeps(now: Date): TickDeps {
  const cfg = configFromEnv();
  const dir = dataDir();
  return {
    now,
    cfg,
    load: () => buildSnapshot(prisma, now, cfg),
    saveSent: (alerts, at, replaced) => saveSent(prisma, alerts, at, replaced),
    removeRows: (keys) => removeRows(prisma, keys),
    markBaseline: (at) => markBaselineDone(prisma, at),
    push: (plan) => sendPushes(plan),
    digest: {
      lastSent: () => fs.readFile(path.join(dir, "digest.last"), "utf8").then((s) => s.trim() || null, () => null),
      markSent: async (ymd) => {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "digest.last"), `${ymd}\n`, "utf8");
      },
      send: (text) => sendDigest(text),
    },
    writeHeartbeat: async (line) => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "tick.heartbeat"), line, "utf8");
    },
  };
}

export function startAlertsLoop(): void {
  if (process.env.ALERTS !== "1") {
    console.info("[alerts] off (set ALERTS=1 to push late and forgotten orders)");
    return;
  }
  const intervalMs = Math.max(Number(process.env.ALERTS_INTERVAL_MS ?? 10 * 60_000) || 0, 5 * 60_000);
  const initialDelayMs = Math.max(Number(process.env.ALERTS_INITIAL_DELAY_MS ?? 2 * 60_000) || 0, 0);
  if (!ntfyConfig()) console.warn("[alerts] NTFY_TOPIC is missing: no push can leave (the morning digest still goes by mail)");
  if (process.env.ORDERBOOK_SYNC !== "1") console.warn("[alerts] ORDERBOOK_SYNC is not 1: the order book is not kept fresh by this worker, the book rules stay quiet");
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await bookTablesExist(prisma))) {
        console.warn("[alerts] order book tables absent: nothing to watch yet");
      } else {
        const r = await alertsTick(realDeps(new Date()));
        console.info("[alerts] pass", r);
      }
    } catch (err) {
      console.error("[alerts] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), intervalMs).unref?.();
    }
  };
  console.info("[alerts] loop start", { intervalMs, initialDelayMs });
  setTimeout(() => void tick(), initialDelayMs).unref?.();
}
