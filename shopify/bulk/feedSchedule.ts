/**
 * When the shop feed worker runs its passes, and what a failed one leaves behind.
 *
 * 2026-12-30: the drift pass timed out on the database for two hours. Each failure was written down as a pass done, so
 * the next one only looked two hours back and the changes of the gap were lost until the night; nobody was told. Now a
 * failed pass moves nothing, the next one covers the whole gap, and the phone rings once the shop has had no update for
 * ALARM_HOURS. A nightly check cut by a deploy is started again the same night, after one short pass: the prices of the
 * day must not wait behind a long check that every deploy cuts.
 */
export type FeedState = { lastDriftAt?: string; lastVerifyDate?: string; lastResult?: string; /** Last pass that failed. */ lastFailAt?: string; verifyFailedAt?: string; /** LINKS_VERSION of the last full check: every size paired with its StockX size. */ links?: number; /** A full check that began and never ended: a deploy cut it. */ verifyStartedAt?: string };
export type FeedPass = { kind: "verify"; night: string } | { kind: "drift"; windowHours: number };

/** Raised when the way sizes are paired changes: the full check then runs at once instead of waiting for the night. */
export const LINKS_VERSION = 1;
const HOUR = 3_600_000;
/** The nightly check may still start this long after its hour. */
const VERIFY_LATE_HOURS = 7;
/** A failed check leaves room for the short passes before it is tried again. */
const VERIFY_RETRY_MS = HOUR;
const MAX_WINDOW_HOURS = 48;
export const ALARM_HOURS = 2;

/** The night a moment belongs to: the day its check hour fell on. */
const nightOf = (now: number, verifyHourUtc: number) => new Date(now - verifyHourUtc * HOUR).toISOString().slice(0, 10);

/** Pure: the pass to run now. */
export function nextPass(state: FeedState, now: number, cfg: { verifyHourUtc: number; minWindowHours: number }): FeedPass {
  if (cfg.verifyHourUtc >= 0) {
    const night = nightOf(now, cfg.verifyHourUtc);
    const lateHours = (now - (Date.parse(`${night}T00:00:00Z`) + cfg.verifyHourUtc * HOUR)) / HOUR;
    const resting = state.verifyFailedAt != null && now - Date.parse(state.verifyFailedAt) < VERIFY_RETRY_MS;
    const due = state.links !== LINKS_VERSION || (state.lastVerifyDate !== night && lateHours < VERIFY_LATE_HOURS);
    const cut = state.verifyStartedAt != null && (state.lastDriftAt == null || Date.parse(state.lastDriftAt) < Date.parse(state.verifyStartedAt));
    if (due && !resting && !cut) return { kind: "verify", night };
  }
  // Everything changed since the last pass that worked.
  const since = state.lastDriftAt ? (now - Date.parse(state.lastDriftAt)) / HOUR : 0;
  return { kind: "drift", windowHours: Math.min(MAX_WINDOW_HOURS, Math.max(cfg.minWindowHours, Math.ceil(since + 1))) };
}

/** Pure: the state after a pass. `startedAt`: what changed since then is for the next one. */
export function afterPass(state: FeedState, pass: FeedPass, r: { ok: boolean; result: string; startedAt: number; endedAt: number }): FeedState {
  const next: FeedState = { ...state, lastResult: r.result };
  if (pass.kind === "verify") delete next.verifyStartedAt;
  if (!r.ok) {
    next.lastFailAt = new Date(r.endedAt).toISOString();
    if (pass.kind === "verify") next.verifyFailedAt = next.lastFailAt;
    return next;
  }
  delete next.lastFailAt;
  if (pass.kind === "verify") {
    next.lastVerifyDate = pass.night;
    next.links = LINKS_VERSION;
    delete next.verifyFailedAt;
  } else next.lastDriftAt = new Date(r.startedAt).toISOString();
  return next;
}

/** Pure: hours without any update of the shop, when it is time to say so. The nightly check updates it too and may last. */
export function silentHours(state: FeedState, now: number): number | null {
  if (!state.lastDriftAt || !state.lastFailAt || Date.parse(state.lastFailAt) < Date.parse(state.lastDriftAt)) return null;
  const h = (now - Date.parse(state.lastDriftAt)) / HOUR;
  return h >= ALARM_HOURS ? Math.floor(h) : null;
}
