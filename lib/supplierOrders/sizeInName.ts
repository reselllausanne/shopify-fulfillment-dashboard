/**
 * Galaxus orders carry no size field: the size is only written at the end of the article name,
 * "Ugg Classic Ultra Mini (38)", "Crocs Classic Clog (45, 46)", "SAXX Boxer (Single pack, S)". A supplier order
 * must never lose it: we order pairs that are already sold, the supplier has to know the sizes.
 * Pure and client-safe (the order page and the picture use it too).
 */

const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

// 38 · 38.5 · 38,5 · 42 2/3 · 45-46 · 40/41 · EU 38 · US W 8 · M · XL · W32/L30 · One size
const NUMBER = String.raw`\d{1,2}(?:[.,]\d)?(?:\s+[12]\/3)?`;
const NUMERIC = new RegExp(String.raw`^(?:(?:EU|US|UK|FR)\s*(?:[WMY]\s*)?)?${NUMBER}(?:\s*[-/]\s*${NUMBER})?[WY]?$`, "i");
const WORD = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL|W\d{2}\s*\/\s*L\d{2}|one\s*size|taille\s+unique)$/i;
const LAST_GROUP = /\s*\(([^()]*)\)\s*$/;

/** The number a size starts with: "42 2/3" → 42.67, "EU 38,5" → 38.5; null for "M". */
function sizeNumber(part: string): number | null {
  const m = /(\d+(?:[.,]\d+)?)(?:\s+(\d)\/(\d))?/.exec(part);
  if (!m) return null;
  const base = Number(m[1].replace(",", "."));
  return base + (m[2] && m[3] && Number(m[3]) > 0 ? Number(m[2]) / Number(m[3]) : 0);
}

function isSize(part: string): boolean {
  if (WORD.test(part)) return true;
  if (!NUMERIC.test(part)) return false;
  const n = sizeNumber(part);
  return n !== null && n > 0 && n <= 60;
}

/** The size in the last brackets of a name and the name without it; null when those brackets hold no size ("(Women's)", "(2023)", "(32 l)"). */
export function readNameSize(name: unknown): { size: string; rest: string } | null {
  const full = squash(name);
  const m = LAST_GROUP.exec(full);
  if (!m) return null;
  const parts = m[1].split(",").map(squash).filter(Boolean);
  if (!parts.length) return null;
  const head = full.slice(0, m.index).trim();
  if (parts.every((p) => isSize(p) && sizeNumber(p) !== null)) {
    if (parts.length === 1) return { size: parts[0], rest: head };
    const [a, b] = parts.map((p) => sizeNumber(p) as number);
    // "(42 2/3, 42.5)": one size in two notations; "(45, 46)": a shoe made for both sizes (Crocs).
    const size = parts.length === 2 && Math.abs(b - a) < 1 ? parts[0] : parts.length === 2 && b - a === 1 ? `${parts[0]}-${parts[1]}` : parts.join("/");
    return { size, rest: head };
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isSize(parts[i])) continue;
    const others = parts.filter((_, j) => j !== i);
    return { size: parts[i], rest: others.length ? `${head} (${others.join(", ")})` : head };
  }
  return null;
}

/** The size written in the last brackets of a name, as written ("38", "EU 38.5", "45-46", "S"); null when there is none. */
export function sizeAtEndOfName(name: unknown): string | null {
  return readNameSize(name)?.size ?? null;
}

const bare = (s: string) => s.toLowerCase().replace(/^eu\s*/, "").replace(/\s+/g, " ");

/**
 * The model name and the size apart: "Ugg Classic Ultra Mini (38)" with no size → name "Ugg Classic Ultra Mini", size "38".
 * A size already known stays; the same size repeated at the end of the name is taken off the name so the sizes of one
 * model read together.
 */
export function splitSizeFromName(productName: unknown, sizeLabel: unknown): { productName: string; sizeLabel: string | null } {
  const name = squash(productName);
  const size = squash(sizeLabel) || null;
  const found = readNameSize(name);
  if (!found || !found.rest) return { productName: name, sizeLabel: size };
  if (size && bare(size) !== bare(found.size)) return { productName: name, sizeLabel: size };
  return { productName: found.rest, sizeLabel: size ?? found.size };
}
