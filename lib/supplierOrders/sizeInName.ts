/**
 * Galaxus orders carry no size field: the size is only written at the end of the article name,
 * "Ugg Classic Ultra Mini (38)". A supplier order must never say "size not specified" for such a pair.
 * Pure and client-safe (the order page and the picture use it too).
 */

const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

// 38 · 38.5 · 38,5 · 42 2/3 · 45-46 · 40/41 · EU 38 · US W 8 · M · XL · One size
const NUMBER = String.raw`\d{1,2}(?:[.,]\d)?(?:\s+[12]\/3)?`;
const SIZE = new RegExp(
  String.raw`^(?:(?:EU|US|UK|FR)\s*(?:[WMY]\s*)?)?${NUMBER}(?:\s*[-/]\s*${NUMBER})?[WY]?$|^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL)$|^one\s*size$|^taille\s+unique$`,
  "i"
);
const LAST_GROUP = /\s*\(([^()]*)\)\s*$/;

/** The size written in the last brackets of a name, as written ("38", "EU 38.5", "XL"); null when the brackets are not a size ("(Women's)", "(2023)"). */
export function sizeAtEndOfName(name: unknown): string | null {
  const m = LAST_GROUP.exec(squash(name));
  if (!m) return null;
  const inside = squash(m[1]);
  if (!SIZE.test(inside)) return null;
  const n = Number(inside.replace(/^[A-Z\s]+/i, "").replace(",", ".").split(/[\s\-/]/)[0]);
  if (/\d/.test(inside) && (!Number.isFinite(n) || n <= 0 || n > 60)) return null;
  return inside;
}

/**
 * The model name and the size apart: "Ugg Classic Ultra Mini (38)" with no size → name "Ugg Classic Ultra Mini", size "38".
 * A size already known stays; the same size repeated at the end of the name is taken off the name so the sizes of one
 * model read together.
 */
export function splitSizeFromName(productName: unknown, sizeLabel: unknown): { productName: string; sizeLabel: string | null } {
  const name = squash(productName);
  const size = squash(sizeLabel) || null;
  const inName = sizeAtEndOfName(name);
  if (!inName) return { productName: name, sizeLabel: size };
  const same = !size || inName.toLowerCase() === size.toLowerCase() || inName.replace(/^EU\s*/i, "") === size.replace(/^EU\s*/i, "");
  if (!same) return { productName: name, sizeLabel: size };
  const bare = name.replace(LAST_GROUP, "").trim();
  if (!bare) return { productName: name, sizeLabel: size ?? inName };
  return { productName: bare, sizeLabel: size ?? inName };
}
