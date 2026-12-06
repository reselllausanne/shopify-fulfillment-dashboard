/**
 * StockX checkout shows the delivery promise as text ("by Dec 12", "Dec 12 – Dec 15",
 * "d'ici le 15 déc."). It used to be stored through `new Date(text)`, which yields
 * garbage (year 2001) or Invalid Date, so the ETA kept in base was unusable. This parses
 * the text into a [min, max] window with the year inferred from `now`.
 */

const MONTHS: Record<string, number> = {
  jan: 0, janv: 0, january: 0, janvier: 0,
  feb: 1, fev: 1, fév: 1, févr: 1, february: 1, février: 1, fevrier: 1,
  mar: 2, mars: 2, march: 2,
  apr: 3, avr: 3, april: 3, avril: 3,
  may: 4, mai: 4,
  jun: 5, juin: 5, june: 5,
  jul: 6, juil: 6, july: 6, juillet: 6,
  aug: 7, aou: 7, août: 7, aout: 7, august: 7,
  sep: 8, sept: 8, september: 8, septembre: 8,
  oct: 9, october: 9, octobre: 9,
  nov: 10, november: 10, novembre: 10,
  dec: 11, déc: 11, december: 11, décembre: 11, decembre: 11,
};

const MONTH_RE = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");
/** "dec 12", "12 dec", optionally followed by "-15" / "– dec 15". */
const DATE_RE = new RegExp(`(?:\\b(\\d{1,2})\\s*(${MONTH_RE})\\b|\\b(${MONTH_RE})\\s*(\\d{1,2})\\b)`, "giu");
const DAY_RANGE_RE = /\b(\d{1,2})\s*[-–—]\s*(\d{1,2})\b/u;

function utcNoon(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day, 12, 0, 0));
}

function inferYear(month: number, day: number, now: Date): number {
  const y = now.getUTCFullYear();
  const candidate = utcNoon(y, month, day);
  // A promise more than 30 days in the past can only mean next year (December → January).
  if (candidate.getTime() < now.getTime() - 30 * 86_400_000) return y + 1;
  // More than 300 days ahead means last year (rare, text from an old page).
  if (candidate.getTime() > now.getTime() + 300 * 86_400_000) return y - 1;
  return y;
}

export type EtaWindow = { min: Date; max: Date };

export function parseStockxEtaText(text: string | null | undefined, now: Date = new Date()): EtaWindow | null {
  if (!text) return null;
  const clean = String(text)
    .toLowerCase()
    .replace(/\./g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;

  const found: Array<{ month: number; day: number }> = [];
  for (const m of clean.matchAll(DATE_RE)) {
    const day = Number(m[1] ?? m[4]);
    const monthKey = (m[2] ?? m[3] ?? "").toLowerCase();
    const month = MONTHS[monthKey];
    if (month === undefined || !Number.isFinite(day) || day < 1 || day > 31) continue;
    found.push({ month, day });
  }
  if (found.length === 0) return null;

  const first = found[0]!;
  let last = found[found.length - 1]!;
  if (found.length === 1) {
    // "dec 12-15" / "12-15 déc": second day shares the month.
    const range = clean.match(DAY_RANGE_RE);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a === first.day && b >= a && b <= 31) last = { month: first.month, day: b };
    }
  }
  const minYear = inferYear(first.month, first.day, now);
  let min = utcNoon(minYear, first.month, first.day);
  let max = utcNoon(inferYear(last.month, last.day, now), last.month, last.day);
  if (max.getTime() < min.getTime()) [min, max] = [max, min];
  // Sanity: a checkout promise lives between yesterday and ~3 months out.
  const lo = now.getTime() - 2 * 86_400_000;
  const hi = now.getTime() + 95 * 86_400_000;
  if (min.getTime() < lo || max.getTime() > hi) return null;
  return { min, max };
}

/** Mon–Fri days strictly after `from` up to and including `to` (UTC dates). 0 when to ≤ from. */
export function businessDaysBetween(from: Date, to: Date): number {
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  if (end <= start) return 0;
  let n = 0;
  for (let t = start + 86_400_000; t <= end; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) n += 1;
  }
  return n;
}
