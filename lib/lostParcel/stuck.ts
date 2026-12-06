/** Business-day logic for "parcel has not moved" alerts (Europe/Zurich, Mon–Fri). */

export const LOST_PARCEL_BUSINESS_DAYS = 3;

const TERMINAL_STATUSES = new Set(["DELIVERED", "RETURNED", "WAITING_FOR_PICKUP"]);

function zurichDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(d);
}

/** Business days (Mon–Fri) elapsed after the day of `since`, up to and including the day of `now`. */
export function businessDaysSince(since: Date, now: Date): number {
  const start = Date.parse(`${zurichDay(since)}T00:00:00Z`);
  const end = Date.parse(`${zurichDay(now)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  let n = 0;
  for (let t = start + 86_400_000; t <= end; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

export function isTerminalStatus(status: string | null | undefined): boolean {
  return TERMINAL_STATUSES.has(String(status ?? "").toUpperCase());
}

/** Newest event timestamp from a Swiss Post events payload, or null. */
export function lastEventAt(events: unknown): Date | null {
  const list = Array.isArray((events as { events?: unknown[] } | null)?.events)
    ? ((events as { events: Array<{ timestamp?: unknown }> }).events)
    : [];
  let best = NaN;
  for (const e of list) {
    const t = typeof e?.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    if (Number.isFinite(t) && (!Number.isFinite(best) || t > best)) best = t;
  }
  return Number.isFinite(best) ? new Date(best) : null;
}

export function isStuck(args: {
  status: string | null | undefined;
  lastMoveAt: Date;
  now: Date;
  thresholdBusinessDays?: number;
}): boolean {
  if (isTerminalStatus(args.status)) return false;
  return businessDaysSince(args.lastMoveAt, args.now) >= (args.thresholdBusinessDays ?? LOST_PARCEL_BUSINESS_DAYS);
}
