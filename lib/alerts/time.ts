/** Small time helpers shared by the alert rules, the digest and the quiet hours. Pure. */

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export const ZONE = "Europe/Zurich";

const parts = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export type ZurichParts = { ymd: string; day: string; month: string; hour: number; minute: number };

/** The wall clock in Zurich, DST included. */
export function zurichParts(d: Date): ZurichParts {
  const p = Object.fromEntries(parts.formatToParts(d).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, day: String(p.day), month: String(p.month), hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

/** "07:30" in Zurich. */
export function hhmm(d: Date): string {
  const z = zurichParts(d);
  return `${String(z.hour).padStart(2, "0")}:${String(z.minute).padStart(2, "0")}`;
}

/** "10.12" in Zurich. */
export function ddmm(d: Date): string {
  const z = zurichParts(d);
  return `${z.day}.${z.month}`;
}

/** "9 h", "35 min", "3 j": the biggest round unit, never "0". */
export function fmtAge(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${Math.max(1, m)} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} j`;
}
