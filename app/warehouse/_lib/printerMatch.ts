/**
 * One printer row serves every desk that has the same model plugged in, but each computer names it its own way:
 * « Inateck PR40 » on the Mac, « Inateck PR40 Label Printer » or « PR40 (USB001) » on Windows. The exact name wins;
 * otherwise the one printer of this computer whose name carries every word of the configured name (or the reverse).
 * Never a guess between two: several candidates, or none, is an error that lists what this computer has.
 */
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);

const carriesAll = (name: string, needed: string[]) => {
  const have = new Set(words(name));
  return needed.length > 0 && needed.every((w) => have.has(w));
};

export function matchPrinterName(systemName: string, printers: string[]): { match: string | null; error: string | null } {
  const wanted = systemName.trim();
  const exact = printers.find((p) => p.trim().toLowerCase() === wanted.toLowerCase());
  if (exact) return { match: exact, error: null };
  const needed = words(wanted);
  let candidates = printers.filter((p) => carriesAll(p, needed));
  if (candidates.length === 0) candidates = printers.filter((p) => carriesAll(wanted, words(p)));
  if (candidates.length === 1) return { match: candidates[0], error: null };
  const seen = printers.length ? printers.join(", ") : "aucune";
  if (candidates.length > 1) return { match: null, error: `Plusieurs imprimantes ressemblent à « ${wanted} » sur ce poste : ${candidates.join(", ")}. Choisir la bonne dans Postes et imprimantes.` };
  return { match: null, error: `Imprimante introuvable sur ce poste : ${wanted}. Imprimantes vues ici : ${seen}.` };
}
