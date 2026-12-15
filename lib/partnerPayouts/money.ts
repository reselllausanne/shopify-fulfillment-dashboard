/**
 * Money helpers. Everything is integer rappen (a safe integer, never a float); a decimal only exists as text at
 * the edges (a Postgres numeric read as text, an amount printed in a file or on a statement).
 */

export const MAX_RAPPEN = 100_000_000_000; // CHF 1 billion: far above any pair, small enough for exact integer math

export function assertRappen(n: number, what = "montant"): number {
  if (!Number.isSafeInteger(n) || Math.abs(n) > MAX_RAPPEN * 10) throw new RangeError(`${what} : nombre entier de centimes requis`);
  return n;
}

/** "12.50" / "12,5" / "12" / "0.1500" → 1250 rappen. Text only: no float is involved. Returns null when it is not a decimal. */
export function decimalToRappen(text: string | number | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  const s = String(text).trim().replace(",", ".");
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[3] ?? "").padEnd(2, "0");
  // Extra digits beyond the centime are rounded half up on the text (a numeric(10,2) never has any).
  let cents = Number(m[2]) * 100 + Number(frac.slice(0, 2));
  if (frac.length > 2 && Number(frac[2]) >= 5) cents += 1;
  return m[1] ? -cents : cents;
}

/** A rate stored as a fraction ("0.1500" = 15 %) → basis points (1500). Text only. */
export function fractionToBp(text: string | number | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  const s = String(text).trim().replace(",", ".");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(4, "0");
  let bp = Number(m[1]) * 10_000 + Number(frac.slice(0, 4));
  if (frac.length > 4 && Number(frac[4]) >= 5) bp += 1;
  return bp;
}

/** price × bp / 10000, rounded half up, on integers. */
export function percentOf(rappen: number, bp: number): number {
  assertRappen(rappen);
  if (!Number.isInteger(bp) || bp < 0) throw new RangeError("taux invalide");
  const sign = rappen < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(rappen) * bp + 5000) / 10_000);
}

/** 12345 → "123.45" (plain, for files and CSV). */
export function rappenToDecimal(rappen: number): string {
  assertRappen(rappen);
  const sign = rappen < 0 ? "-" : "";
  const abs = Math.abs(rappen);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** 123456 → "1'234.56" (Swiss display, for statements and pages). */
export function formatChf(rappen: number): string {
  const [int, dec] = rappenToDecimal(Math.abs(rappen)).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, "’");
  return `${rappen < 0 ? "-" : ""}${grouped}.${dec}`;
}

/** Sum that refuses to leave the safe integer range. */
export function sumRappen(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) total = assertRappen(total + v);
  return total;
}

/** A Postgres bigint / numeric read as text or bigint → number. */
export function toRappen(value: unknown): number {
  if (typeof value === "bigint") return assertRappen(Number(value));
  if (typeof value === "number") return assertRappen(value);
  const n = Number(String(value ?? "0"));
  return assertRappen(n);
}
