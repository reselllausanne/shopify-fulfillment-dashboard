/**
 * The text read on a Nike outlet shelf tag → style code and today's price.
 * A tag shows the code, the name, the recommended price, the 30-day lowest (struck through)
 * and « Prix De Vente » in large digits (read on its own, as `priceText`).
 */
export type ShopTag = {
  styleColor: string;
  name: string | null;
  /** Null when the big price could not be read: never guessed. */
  priceChf: number | null;
  retailChf: number | null;
};

const LETTER: Record<string, string> = { "0": "O", "1": "I", "5": "S", "8": "B", "2": "Z" };
const DIGIT: Record<string, string> = { O: "0", Q: "0", D: "0", I: "1", L: "1", "|": "1", S: "5", B: "8", Z: "2" };
const map = (s: string, table: Record<string, string>) => [...s].map((c) => table[c] ?? c).join("");

/** « HF7052-010 » from a line, repairing the usual letter/digit mix-ups by position. */
export function readStyleCode(line: string): string | null {
  const m = line.toUpperCase().match(/\b([A-Z0-9]{2})([0-9OQDIL|SBZ]{4})\s?[-–—]\s?([0-9OQDIL|SBZ]{3})\b/);
  if (m) {
    const letters = map(m[1], LETTER);
    if (/^[A-Z]{2}$/.test(letters)) return `${letters}${map(m[2], DIGIT)}-${map(m[3], DIGIT)}`;
  }
  // Older styles are six digits: 687977-020.
  return line.match(/\b(\d{6})-(\d{3})\b/)?.slice(1, 3).join("-") ?? null;
}

const amount = (text: string): number | null => {
  const all = [...text.matchAll(/(\d{1,3})\s?[.,]\s?(\d{2})(?!\d)/g)];
  const last = all.at(-1);
  return last ? Number(`${last[1]}.${last[2]}`) : null;
};

export function parseTagText(lines: string[], priceText: string): ShopTag | null {
  const at = lines.findIndex((l) => readStyleCode(l) != null);
  if (at < 0) return null;
  const styleColor = readStyleCode(lines[at])!;
  const name = lines[at + 1]?.trim() || null;
  const conseille = lines.findIndex((l) => /conse/i.test(l));
  // Without a readable « Conseillé », the first « CHF x » on the tag is the recommended price.
  const retailChf =
    (conseille < 0 ? null : (amount(lines[conseille]) ?? amount(lines[conseille + 1] ?? ""))) ??
    amount(lines.find((l) => /CHF\s*\d/i.test(l)) ?? "");
  let priceChf = amount(priceText);
  // A price above the recommended one is a misread.
  if (priceChf != null && (priceChf < 5 || (retailChf != null && priceChf > retailChf))) priceChf = null;
  return { styleColor, name, priceChf, retailChf };
}
