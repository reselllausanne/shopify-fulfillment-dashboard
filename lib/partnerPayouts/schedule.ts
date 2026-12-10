import type { PayoutFrequency } from "./types";

/**
 * Payout periods, in the business time zone (Europe/Zurich). A depositor gets at most one payout per period:
 *   WEEKLY    the period starts on Monday 00:00
 *   BIWEEKLY  every second Monday (weeks counted from Monday 1970-01-05, even weeks start a period)
 *   MONTHLY   the 1st of the month 00:00
 * Pure, no I/O.
 */

const TZ = "Europe/Zurich";
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const EPOCH_MONDAY = Date.UTC(1970, 0, 5);

const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export type ZurichParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

export function zurichParts(at: Date): ZurichParts {
  const get: Record<string, number> = {};
  for (const p of fmt.formatToParts(at)) if (p.type !== "literal") get[p.type] = Number(p.value);
  return { year: get.year, month: get.month, day: get.day, hour: get.hour, minute: get.minute, second: get.second };
}

function offsetMs(at: Date): number {
  const p = zurichParts(at);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant of midnight, Zurich time, of a calendar day. */
export function zurichMidnight(year: number, month: number, day: number): Date {
  const guess = Date.UTC(year, month - 1, day);
  let t = guess - offsetMs(new Date(guess));
  t = guess - offsetMs(new Date(t));
  return new Date(t);
}

/** Calendar day (Zurich) of an instant, as a UTC-midnight number (stable arithmetic on whole days). */
function zurichDayNumber(at: Date): number {
  const p = zurichParts(at);
  return Date.UTC(p.year, p.month - 1, p.day);
}

function mondayOfWeek(dayNumber: number): number {
  const weekday = new Date(dayNumber).getUTCDay(); // 0 = Sunday
  const back = (weekday + 6) % 7;
  return dayNumber - back * DAY_MS;
}

function dayNumberToMidnight(dayNumber: number): Date {
  const d = new Date(dayNumber);
  return zurichMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** Start of the period (of this frequency) that contains `at`. */
export function periodStart(frequency: PayoutFrequency, at: Date): Date {
  const day = zurichDayNumber(at);
  if (frequency === "MONTHLY") {
    const p = zurichParts(at);
    return zurichMidnight(p.year, p.month, 1);
  }
  let monday = mondayOfWeek(day);
  if (frequency === "BIWEEKLY") {
    const weeks = Math.round((monday - EPOCH_MONDAY) / WEEK_MS);
    if (weeks % 2 !== 0) monday -= WEEK_MS;
  }
  return dayNumberToMidnight(monday);
}

/** Start of the next period, strictly after `at`: the next scheduled payout run. */
export function nextPeriodStart(frequency: PayoutFrequency, at: Date): Date {
  const current = periodStart(frequency, at);
  if (frequency === "MONTHLY") {
    const p = zurichParts(current);
    return p.month === 12 ? zurichMidnight(p.year + 1, 1, 1) : zurichMidnight(p.year, p.month + 1, 1);
  }
  const span = frequency === "BIWEEKLY" ? 2 * WEEK_MS : WEEK_MS;
  return dayNumberToMidnight(zurichDayNumber(current) + span);
}

/**
 * Is a depositor due a payout at `asOf`? Yes when no payout (draft excluded: it is refreshed, not repeated) was
 * created since the current period began.
 */
export function isDue(frequency: PayoutFrequency, lastPayoutAt: Date | null, asOf: Date): boolean {
  if (!lastPayoutAt) return true;
  return lastPayoutAt.getTime() < periodStart(frequency, asOf).getTime();
}

/** Calendar year of an instant in the business time zone (statement numbers restart each year). */
export function zurichYear(at: Date): number {
  return zurichParts(at).year;
}

/** The next working day (Mon-Fri) after `at`, as YYYY-MM-DD (Zurich): the execution date asked from the bank. */
export function nextBusinessDay(at: Date): string {
  let day = zurichDayNumber(at) + DAY_MS;
  for (let i = 0; i < 7; i += 1) {
    const wd = new Date(day).getUTCDay();
    if (wd !== 0 && wd !== 6) break;
    day += DAY_MS;
  }
  const d = new Date(day);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD (a Zurich calendar day) → midnight of that day, or null when it is not a date. */
export function zurichDayStart(day: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return zurichMidnight(y, mo, d);
}

/** The instant after the last moment of that Zurich day (exclusive end of a range). */
export function zurichDayEnd(day: string | null | undefined): Date | null {
  const start = zurichDayStart(day);
  if (!start) return null;
  const p = zurichParts(new Date(start.getTime() + 36 * 3_600_000));
  return zurichMidnight(p.year, p.month, p.day);
}
