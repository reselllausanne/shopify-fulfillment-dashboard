import type { Heartbeats, LoopBeat, LoopName } from "./types";

/**
 * In-memory heartbeats of the background loops. Each loop calls `touch("<name>")` after a pass that worked; the
 * alert rules read the ages. The alerts loop runs in the same process (the ops background worker), so a plain
 * module variable is enough: after a restart every loop gets a grace period counted from the process start.
 */

export const LOOP_NAMES: readonly LoopName[] = ["orderbook", "stockxSync", "mail", "inbound"];

type Detail = { channels?: Record<string, { ok: boolean }> };

const startedAt = Date.now();
const last = new Map<LoopName, number>();
const streaks = new Map<string, number>();

/** A pass of the loop worked. `detail.channels` (order book only) tells which channel was read and how it went. */
export function touch(name: LoopName, detail?: Detail, at: number = Date.now()): void {
  last.set(name, at);
  if (name !== "orderbook" || !detail?.channels) return;
  for (const [channel, outcome] of Object.entries(detail.channels)) streaks.set(channel, outcome.ok ? 0 : (streaks.get(channel) ?? 0) + 1);
}

/** Milliseconds since each loop last worked; null when it has not yet in this process. */
export function ages(now: number = Date.now()): Record<LoopName, number | null> {
  const out = {} as Record<LoopName, number | null>;
  for (const n of LOOP_NAMES) out[n] = last.has(n) ? Math.max(0, now - last.get(n)!) : null;
  return out;
}

const on = (v: string | undefined) => v === "1";

/** Which loops this process was asked to run (the same flags the loops themselves read). */
export function enabledLoops(env: NodeJS.ProcessEnv = process.env): Record<LoopName, boolean> {
  return {
    orderbook: on(env.ORDERBOOK_SYNC),
    stockxSync: on(env.ORDERBOOK_STOCKX_SYNC),
    mail: on(env.ORDERBOOK_MAIL_TRACKING) && Boolean(String(env.STOCKX_OTP_IMAP_USER ?? "").trim() && String(env.STOCKX_OTP_IMAP_PASSWORD ?? "").trim()),
    inbound: on(env.STOCKX_INBOUND_SYNC),
  };
}

/** The shape the rules read. */
export function heartbeatsNow(now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): Heartbeats {
  const enabled = enabledLoops(env);
  const loops = {} as Record<LoopName, LoopBeat>;
  for (const n of LOOP_NAMES) {
    loops[n] = { enabled: enabled[n], lastAt: last.has(n) ? new Date(last.get(n)!) : null, failStreaks: n === "orderbook" ? Object.fromEntries(streaks) : {} };
  }
  return { startedAt: new Date(startedAt), loops };
}

/** Tests only. */
export function resetHeartbeats(): void {
  last.clear();
  streaks.clear();
}
