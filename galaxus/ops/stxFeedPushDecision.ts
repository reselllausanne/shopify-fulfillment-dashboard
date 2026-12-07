/**
 * Cadence of the Galaxus stock-price push triggered by StockX price ingests.
 *
 * Every pckt wave patches the feed snapshot for its keys (cheap, keeps the file right) and
 * then asked for a full stock-price export + SFTP. With a flush every 10 min per ingesting
 * process that made 36 full exports a day (avg 30 min each, 48 h to 2026-12-07), i.e. the
 * DB exporting 18 h a day and every deploy draining for 25 min. Galaxus does not need the
 * file more often than every `minIntervalMs`: the patched snapshot waits for the next slot.
 */
export const DEFAULT_STX_PUSH_MIN_INTERVAL_MIN = 120;

export function stxPushMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.GALAXUS_STX_PUSH_MIN_INTERVAL_MIN ?? DEFAULT_STX_PUSH_MIN_INTERVAL_MIN);
  return Number.isFinite(raw) && raw >= 0 ? raw * 60_000 : DEFAULT_STX_PUSH_MIN_INTERVAL_MIN * 60_000;
}

export type StxFeedPushDecision =
  | { push: true; reason: "no_recent_run" | "interval_off" }
  | { push: false; reason: "pending_trigger" | "recent_run"; waitMs: number };

/** Pure. `lastRunStartedAt` = newest stx-refresh stock-price/full run (active or finished). */
export function decideStxFeedPush(input: {
  lastRunStartedAt: Date | string | null;
  pendingTriggers: number;
  now?: number;
  minIntervalMs?: number;
}): StxFeedPushDecision {
  const minIntervalMs = input.minIntervalMs ?? stxPushMinIntervalMs();
  if (minIntervalMs <= 0) return { push: true, reason: "interval_off" };
  // A queued trigger will export everything patched so far: nothing to add.
  if (input.pendingTriggers > 0) return { push: false, reason: "pending_trigger", waitMs: 0 };
  const now = input.now ?? Date.now();
  const last = input.lastRunStartedAt ? new Date(input.lastRunStartedAt).getTime() : NaN;
  if (!Number.isFinite(last) || last > now) return { push: true, reason: "no_recent_run" };
  const elapsed = now - last;
  if (elapsed >= minIntervalMs) return { push: true, reason: "no_recent_run" };
  return { push: false, reason: "recent_run", waitMs: minIntervalMs - elapsed };
}
