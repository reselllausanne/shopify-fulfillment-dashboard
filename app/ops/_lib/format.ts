/** Prototype clock: mock data is relative to this instant so SSR and client render the same text. */
export const NOW = new Date("2026-12-07T13:00:00+01:00");

const chfFormat = new Intl.NumberFormat("de-CH", { style: "currency", currency: "CHF", minimumFractionDigits: 2 });

export function chf(n: number | null | undefined): string {
  if (n == null) return "—";
  return chfFormat.format(n);
}

export function ageLabel(hours: number): string {
  if (hours < 1) return "< 1 h";
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} j`;
}

const dateFmt = new Intl.DateTimeFormat("fr-CH", { day: "2-digit", month: "short", timeZone: "Europe/Zurich" });
const dateTimeFmt = new Intl.DateTimeFormat("fr-CH", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Zurich",
});
const timeFmt = new Intl.DateTimeFormat("fr-CH", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" });

export function dateLabel(iso: string): string {
  return dateFmt.format(new Date(iso));
}

export function dateTimeLabel(iso: string): string {
  return dateTimeFmt.format(new Date(iso));
}

export function timeLabel(iso: string): string {
  return timeFmt.format(new Date(iso));
}

export function hoursAgo(h: number): string {
  return new Date(NOW.getTime() - h * 3_600_000).toISOString();
}

export function marginPct(sale: number, cost: number | null): number | null {
  if (cost == null || sale <= 0) return null;
  return ((sale - cost) / sale) * 100;
}
