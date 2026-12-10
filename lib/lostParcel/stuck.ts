/**
 * "Parcel has not moved" rules, pure (no database, no network, no `process` at module level: the SAV screens
 * import this file in the browser too).
 *
 * A business day is Monday to Friday in Europe/Zurich, minus the Vaud public holidays (the parcels leave from
 * Vaud). The day of the last carrier scan does not count, today counts: a parcel scanned on Monday and silent
 * since is at 3 business days on Thursday.
 */

export const LOST_PARCEL_BUSINESS_DAYS = 3;

/** LOST_PARCEL_BUSINESS_DAYS from the environment (1 to 15), else 3. */
export function lostParcelThreshold(env: Record<string, string | undefined>): number {
  const n = Math.floor(Number(env.LOST_PARCEL_BUSINESS_DAYS));
  return Number.isFinite(n) && n >= 1 && n <= 15 ? n : LOST_PARCEL_BUSINESS_DAYS;
}

/** Swiss Post statuses after which a silent parcel is not lost: delivered, waiting at a post office, coming back. */
const TERMINAL_STATUSES = new Set(["DELIVERED", "RETURNED", "WAITING_FOR_PICKUP"]);

export function isTerminalStatus(status: string | null | undefined): boolean {
  return TERMINAL_STATUSES.has(String(status ?? "").toUpperCase());
}

/**
 * Swiss Post statuses that end the journey: delivered (a parcel collected at a post office or a PickPost is
 * delivered too) or returned to the sender. Swiss Post's fair use: such a parcel is never asked about again.
 * Waiting for pickup is not one of them: the parcel is still to be collected or sent back.
 */
const FINAL_STATUSES = new Set(["DELIVERED", "RETURNED"]);

export function isFinalStatus(status: string | null | undefined): boolean {
  return FINAL_STATUSES.has(String(status ?? "").toUpperCase());
}

/** Swiss Post's fair use: no more requests about a parcel after 10 days without a new event. */
export const TRACKING_STOP_DAYS = 10;

const DAY_MS = 86_400_000;

const validDate = (v: Date | string | null | undefined): Date | null => {
  const d = v ? new Date(v) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
};

/** The last news of a parcel: its newest carrier event, the moment it was seen moving again, else its departure. */
export function lastNewsAt(p: { lastScanAt?: Date | string | null; movedAt?: Date | string | null; shippedAt: Date | string }): Date | null {
  let best = validDate(p.shippedAt);
  for (const v of [p.lastScanAt, p.movedAt]) {
    const d = validDate(v);
    if (d && (!best || d.getTime() > best.getTime())) best = d;
  }
  return best;
}

/** Ten days or more since the last news: Swiss Post is not asked about the parcel any more. */
export function trackingStopDue(lastNews: Date | null, now: Date): boolean {
  return lastNews !== null && now.getTime() - lastNews.getTime() >= TRACKING_STOP_DAYS * DAY_MS;
}

const ymdOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const ZURICH_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" });

/** "2026-12-10": the calendar day in Zurich. */
export function zurichDay(d: Date): string {
  return ZURICH_DAY.format(d);
}

/** Easter Sunday of a Gregorian year, as "YYYY-MM-DD" (anonymous Gregorian algorithm). */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const holidayCache = new Map<number, Set<string>>();

/**
 * The public holidays of the canton of Vaud: New Year (1 and 2 January), Good Friday, Easter Monday, Ascension,
 * Whit Monday, 1 August, the Monday after the federal fast (third Sunday of September), Christmas.
 */
export function vaudHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const easter = Date.parse(`${easterSunday(year)}T00:00:00Z`);
  const firstSeptember = Date.UTC(year, 8, 1);
  const firstSunday = firstSeptember + ((7 - new Date(firstSeptember).getUTCDay()) % 7) * DAY_MS;
  const fastMonday = firstSunday + 15 * DAY_MS;
  const days = new Set<string>([
    `${year}-01-01`,
    `${year}-01-02`,
    ymdOf(easter - 2 * DAY_MS),
    ymdOf(easter + DAY_MS),
    ymdOf(easter + 39 * DAY_MS),
    ymdOf(easter + 50 * DAY_MS),
    `${year}-08-01`,
    ymdOf(fastMonday),
    `${year}-12-25`,
  ]);
  holidayCache.set(year, days);
  return days;
}

/** "YYYY-MM-DD" is a working day: not Saturday, not Sunday, not a Vaud public holiday. */
export function isBusinessDay(ymd: string): boolean {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(t)) return false;
  const dow = new Date(t).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !vaudHolidays(new Date(t).getUTCFullYear()).has(ymd);
}

/** Business days after the day of `since`, up to and including the day of `now` (Zurich calendar). */
export function businessDaysSince(since: Date, now: Date): number {
  const start = Date.parse(`${zurichDay(since)}T00:00:00Z`);
  const end = Date.parse(`${zurichDay(now)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  let n = 0;
  for (let t = start + DAY_MS; t <= end; t += DAY_MS) {
    if (isBusinessDay(ymdOf(t))) n++;
  }
  return n;
}

type RawEvent = { timestamp?: unknown; title?: unknown; subtitle?: unknown; code?: unknown; location?: unknown };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function eventsOf(payload: unknown): RawEvent[] {
  if (Array.isArray(payload)) return payload as RawEvent[];
  const inner = (payload as { events?: unknown } | null)?.events;
  return Array.isArray(inner) ? (inner as RawEvent[]) : [];
}

function placeOf(location: unknown): string | null {
  if (typeof location === "string") return str(location);
  if (location && typeof location === "object") {
    const l = location as Record<string, unknown>;
    return str(l.name) ?? str(l.city) ?? str(l.locationName) ?? null;
  }
  return null;
}

/** The newest carrier event of a Swiss Post events payload (`{ events: [...] }` or a bare list), or null. */
export function lastEvent(payload: unknown): { at: Date; text: string | null } | null {
  let best: { t: number; e: RawEvent } | null = null;
  for (const e of eventsOf(payload)) {
    const t = typeof e?.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    if (Number.isFinite(t) && (!best || t > best.t)) best = { t, e };
  }
  if (!best) return null;
  const words = str(best.e.title) ?? str(best.e.subtitle) ?? str(best.e.code);
  const place = placeOf(best.e.location);
  return { at: new Date(best.t), text: words && place ? `${words} (${place})` : words ?? place };
}

/** Newest event timestamp from a Swiss Post events payload, or null. */
export function lastEventAt(payload: unknown): Date | null {
  return lastEvent(payload)?.at ?? null;
}

/**
 * Since when a parcel is silent: its newest carrier scan, or its departure when the carrier never scanned it
 * (or only before it left, like the electronic pre-advice of the label).
 */
export function silentSince(lastScanAt: Date | string | null | undefined, shippedAt: Date | string): Date {
  const shipped = new Date(shippedAt);
  const scan = lastScanAt ? new Date(lastScanAt) : null;
  return scan && Number.isFinite(scan.getTime()) && scan.getTime() > shipped.getTime() ? scan : shipped;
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

/** One parcel number whatever way it is written ("99.60.123456.12345678" = "996012345612345678"). */
export function compactTracking(code: string | null | undefined): string {
  return String(code ?? "").replace(/[\s.\-]/g, "").toUpperCase();
}

/** The public Swiss Post tracking page of a parcel (www.post.ch forwards to the current tracking app). */
export function swissPostTrackingLink(code: string): string {
  return `https://www.post.ch/swisspost-tracking?formattedParcelCodes=${encodeURIComponent(compactTracking(code))}`;
}
