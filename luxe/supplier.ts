import { COLORS, INCLUSIONS, MARKS, MATERIALS, PARTS } from "./dictionary";

/** What the supplier's product page says about one piece (its list feed carries neither condition nor location). */
export type SupplierDetail = {
  condition: string | null;
  location: string;
  ready: boolean;
  defects: string;
  spec: Record<string, string>;
  meas: Record<string, string>;
};

export type Condition = "good" | "excellent" | "pristine" | "unworn";

/** The product metafield `luxe.fiche`: codes only, the theme writes them in the visitor's language. */
export type Fiche = {
  condition: Condition;
  defects: Array<[part: string, marks: string[]]>;
  dims: Array<[name: string, cm: number]>;
  materials: string[];
  color: string | null;
  year: string | null;
  inclusions: string[];
  /** Photo positions (from 1) that are close-ups: they fill their tile instead of floating on it. */
  closeups: number[];
  /** Photo positions with white side margins baked in: they are enlarged to fill their tile. */
  bands: number[];
  /** Position of the photo worn by a model, shown on hover in the list. */
  worn: number | null;
};

/** « 2010-2026 » says nothing: a span above ten years is left out. */
export function yearLabel(raw: string | undefined): string | null {
  const [from, to] = (raw ?? "").split("-").map((y) => Number.parseInt(y, 10));
  if (!from) return null;
  if (!to) return String(from);
  return to - from > 10 ? null : `${from}–${to}`;
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const pairs = (html: string, tag: string) =>
  Object.fromEntries(
    [...html.matchAll(new RegExp(`<${tag} class="label">([^<]*)</${tag}>\\s*<${tag} class="value">([\\s\\S]*?)</${tag}>`, "g"))].map((m) => [text(m[1]!), text(m[2]!)]),
  );

export function parseDetail(html: string): SupplierDetail {
  return {
    condition: html.match(/data-condition="([^"]*)"/)?.[1] ?? null,
    location: text(html.match(/>\s*Location:([^<]*)</)?.[1] ?? ""),
    ready: /inline-richtext caption[^>]*>\s*Ready to Ship/.test(html),
    defects: text(html.match(/subtitle">Condition details<\/p>\s*<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? ""),
    spec: pairs(html, "div"),
    meas: pairs(html, "span"),
  };
}

/** A price ending in .95 is one our account cannot open (404 on the product page): never listed. */
export const isOpenToUs = (price: string) => !price.endsWith(".95");

const CONDITIONS: Record<string, Condition> = { Good: "good", Excellent: "excellent", Pristine: "pristine", Unworn: "unworn" };
const DIMS: Array<[string, string]> = [["Width", "width"], ["Length", "height"], ["Depth", "depth"], ["Handle Drop", "handle_drop"], ["Shoulder Drop", "strap_drop"]];

/**
 * Materials the title names. The supplier's own field often gives the leather trim alone: a raffia basket or a canvas
 * bag is filed under « Calf Leather ».
 */
const TITLE_MATERIALS: Array<[RegExp, string]> = [
  [/\b(Coated Canvas|Goyardine|GG Supreme|Spalmati|GG Imprime)\b/i, "coated"],
  [/\bDamier\b/i, "damier"],
  [/\b(Canvas|Toile)\b(?! De Jouy)/i, "canvas"],
  [/\bRaffia\b/i, "raffia"],
  [/\b(Nylon|Tessuto)\b/i, "nylon"],
  [/\bDenim\b/i, "denim"],
  [/\bVelvet\b/i, "velvet"],
  [/\bTweed\b/i, "tweed"],
  [/\bSuede\b/i, "suede"],
  [/\bShearling\b/i, "shearling"],
  [/\bMesh\b/i, "mesh"],
  [/\bWool\b/i, "wool"],
];

export function titleMaterials(house: string, title: string): string[] {
  if (house === "Louis Vuitton" && /\bMonogram\b/i.test(title)) return ["monogram"];
  const hits = TITLE_MATERIALS.filter(([re]) => re.test(title)).map(([, code]) => code);
  return hits.includes("coated") || hits.includes("damier") ? hits.filter((c) => c !== "canvas") : hits;
}

/**
 * The piece as our page shows it, or the reason it stays out. Nothing is dropped in silence: a mark, a material or an
 * accessory we have no word for keeps the piece out, so a page never hides a flaw the supplier declares.
 */
export function toFiche(d: SupplierDetail, checked: { house?: string; title?: string; color?: string | null; closeups?: number[]; bands?: number[]; worn?: number | null } = {}): { fiche: Fiche } | { out: string } {
  const condition = CONDITIONS[d.condition ?? ""];
  if (!condition) return { out: `état « ${d.condition ?? "?"} »` };
  if (!d.ready || d.location !== "Netherlands") return { out: `stock : ${d.location || "?"}` };

  const defects = new Map<string, string[]>();
  for (const line of d.defects.split(/\.\s*/).map((s) => s.trim()).filter(Boolean)) {
    const m = line.match(/^(.+?) Feature\(s\) (.+)$/);
    const part = m && PARTS[m[1]!];
    const mark = m && MARKS[m[2]!];
    if (!part || !mark) return { out: `défaut « ${line} »` };
    const marks = defects.get(part[0]) ?? [];
    if (!marks.includes(mark[0])) marks.push(mark[0]);
    defects.set(part[0], marks);
  }

  const codes = (raw: string | undefined, table: Record<string, readonly [string, ...string[]]>) => {
    const known: string[] = [];
    for (const term of (raw ?? "").split(/,\s*/).filter((t) => t && t !== "None")) {
      const hit = table[term];
      if (!hit) return { unknown: term };
      if (!known.includes(hit[0])) known.push(hit[0]);
    }
    return { known };
  };
  const materials = codes(d.spec["Product Materials"], MATERIALS);
  if (!materials.known) return { out: `matière « ${materials.unknown} »` };
  const inclusions = codes(d.spec.Inclusions, INCLUSIONS);
  if (!inclusions.known) return { out: `accessoire « ${inclusions.unknown} »` };

  const dims: Fiche["dims"] = [];
  for (const [label, name] of DIMS) {
    const cm = Number.parseFloat(d.meas[label] ?? "");
    if (cm > 0) dims.push([name, cm]);
  }
  return {
    fiche: {
      condition,
      defects: [...defects],
      dims,
      materials: [...new Set([...titleMaterials(checked.house ?? "", checked.title ?? ""), ...materials.known])],
      color: checked.color === undefined ? (COLORS[d.spec.Color ?? ""]?.[0] ?? null) : checked.color,
      year: yearLabel(d.spec["Year of Manufacture"]),
      inclusions: inclusions.known,
      closeups: checked.closeups ?? [],
      bands: checked.bands ?? [],
      worn: checked.worn ?? null,
    },
  };
}
