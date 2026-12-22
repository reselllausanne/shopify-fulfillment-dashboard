/** Reading Amazon search results (pckt /v1/amazon/search) against one of our StockX models. */

const NOISE = /\((women'?s|men'?s|kids|gs|ps|td|toddler|infant|youth|unisex)\)/gi;

/** What a shopper would type: our model name without "(Women's)"-style suffixes. */
export function searchQueryFor(name: string): string {
  return name.replace(NOISE, " ").replace(/\s+/g, " ").trim();
}

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);

/**
 * A result is our model when its title carries the brand, the first model word after the brand and every model
 * or set number of the name ("Nike Air Max 270 Black" → "air", "270"; "LEGO … Set 10280" → "10280").
 * Colours get translated on Amazon, so they never count. Titles glue words ("LowmelSneaker"), so words are
 * looked for inside the squashed title.
 */
export function matchesModel(name: string, brand: string, title: string): boolean {
  const t = title.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
  const brandWords = words(brand);
  if (!brandWords.length || !brandWords.every((w) => t.includes(w))) return false;
  const model = words(searchQueryFor(name)).filter((w) => !brandWords.includes(w));
  // Model and set numbers ("270", "990v6", LEGO "10280") must match wherever they sit in the name.
  const key = model.length ? [model[0], ...model.slice(1).filter((w) => /\d/.test(w))] : [];
  return key.length > 0 && key.every((w) => t.includes(w));
}

/** "50+ Mal im letzten Monat gekauft", "1K+ bought in past month", "1.000+ achetés" → 50, 1000, 1000. */
export function parseBoughtLastMonth(raw: string | null | undefined): number | null {
  const m = String(raw ?? "").match(/(\d+(?:[.,]\d+)?)\s*(k|tsd\.?|mio\.?)?\s*\+/i);
  if (!m) return null;
  const n = Number(m[1].replace(/[.,](?=\d{3}\b)/, "").replace(",", "."));
  const unit = (m[2] ?? "").toLowerCase();
  const mult = unit.startsWith("k") || unit.startsWith("tsd") ? 1000 : unit.startsWith("mio") ? 1_000_000 : 1;
  return Number.isFinite(n) ? Math.round(n * mult) : null;
}
