/**
 * Language edition of a card / board game as its name writes it: « Sprache: Französisch », « (FR) », « (Japanese) ».
 * Each edition has its own barcode, so two languages under one code mean one source is wrong. Null: no language written.
 */
const WORDS: Record<string, string> = {
  englisch: "anglais", english: "anglais", anglais: "anglais", en: "anglais",
  deutsch: "allemand", german: "allemand", allemand: "allemand", de: "allemand",
  "französisch": "français", franzosisch: "français", french: "français", "français": "français", fr: "français",
  italienisch: "italien", italian: "italien", italien: "italien", it: "italien",
  spanisch: "espagnol", spanish: "espagnol", espagnol: "espagnol", es: "espagnol",
  japanisch: "japonais", japanese: "japonais", japonais: "japonais", jp: "japonais",
  koreanisch: "coréen", korean: "coréen", "coréen": "coréen", kr: "coréen",
  chinesisch: "chinois", chinese: "chinois", chinois: "chinois", cn: "chinois",
};

export function productLanguage(...texts: (string | null | undefined)[]): string | null {
  for (const text of texts) {
    const s = String(text ?? "").normalize("NFC");
    const labeled = /\b(?:Sprache|Langue|Language)\s*:\s*(\p{L}+)/iu.exec(s);
    if (labeled && WORDS[labeled[1].toLowerCase()]) return WORDS[labeled[1].toLowerCase()];
    // Two-letter codes count in capitals only; the last bracket is the edition.
    for (const m of [...s.matchAll(/\((\p{L}+)(?=[,)])/gu)].reverse()) {
      if (m[1].length === 2 && m[1] !== m[1].toUpperCase()) continue;
      const found = WORDS[m[1].toLowerCase()];
      if (found) return found;
    }
  }
  return null;
}

/** The languages named by these rows, each once. More than one = the sources contradict each other. */
export function namedLanguages(rows: { name?: string | null; sizeLabel?: string | null }[]): string[] {
  return [...new Set(rows.map((r) => productLanguage(r.name, r.sizeLabel)).filter((l): l is string => l !== null))];
}
