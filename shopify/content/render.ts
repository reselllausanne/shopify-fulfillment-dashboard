/**
 * Deterministic parts of a product page: Google title, spec list, HTML body,
 * alt text per image. Built from facts by code, so they are never invented.
 * Nothing here names the shop: the theme adds the shop name, so a rebrand needs no rewrite.
 */
import type { ProductFacts } from "./facts";
import type { GeneratedContent, LangContent } from "./generate";

export type Lang = "fr" | "de" | "en";
export const LANGS: Lang[] = ["fr", "de", "en"];

const LABELS: Record<Lang, Record<string, string>> = {
  fr: { brand: "Marque", model: "Modèle", colorway: "Coloris", style: "Référence", release: "Date de sortie", material: "Matière principale", made: "Fabriqué en", faq: "Questions fréquentes" },
  de: { brand: "Marke", model: "Modell", colorway: "Farbvariante", style: "Artikelnummer", release: "Erscheinungsdatum", material: "Hauptmaterial", made: "Hergestellt in", faq: "Häufige Fragen" },
  en: { brand: "Brand", model: "Model", colorway: "Colorway", style: "Style code", release: "Release date", material: "Main material", made: "Made in", faq: "Frequently asked questions" },
};

const TITLE_SUFFIXES: Record<Lang, string[]> = {
  fr: [" – acheter en Suisse", " – Suisse", ""],
  de: [" kaufen Schweiz", " – Schweiz", ""],
  en: [" – Buy in Switzerland", " – Switzerland", ""],
};

const MATERIALS: Record<string, Record<Lang, string>> = {
  leather: { fr: "Cuir", de: "Leder", en: "Leather" },
  suede: { fr: "Daim", de: "Wildleder", en: "Suede" },
  nubuck: { fr: "Nubuck", de: "Nubuk", en: "Nubuck" },
  mesh: { fr: "Mesh", de: "Mesh", en: "Mesh" },
  canvas: { fr: "Toile", de: "Canvas", en: "Canvas" },
  cotton: { fr: "Coton", de: "Baumwolle", en: "Cotton" },
  nylon: { fr: "Nylon", de: "Nylon", en: "Nylon" },
  polyester: { fr: "Polyester", de: "Polyester", en: "Polyester" },
  knit: { fr: "Maille", de: "Strick", en: "Knit" },
  wool: { fr: "Laine", de: "Wolle", en: "Wool" },
  fleece: { fr: "Polaire", de: "Fleece", en: "Fleece" },
  denim: { fr: "Denim", de: "Denim", en: "Denim" },
  rubber: { fr: "Caoutchouc", de: "Gummi", en: "Rubber" },
  sheepskin: { fr: "Peau de mouton", de: "Lammfell", en: "Sheepskin" },
  synthetic: { fr: "Synthétique", de: "Synthetik", en: "Synthetic" },
  textile: { fr: "Textile", de: "Textil", en: "Textile" },
};

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function seoTitle(f: ProductFacts, lang: Lang): string {
  for (const suffix of TITLE_SUFFIXES[lang]) {
    const t = `${f.title}${suffix}`;
    if (t.length <= 60) return t;
  }
  return f.title;
}

function formatDate(iso: string, lang: Lang): string {
  const d = new Date(`${iso}T12:00:00Z`);
  const locale = lang === "fr" ? "fr-CH" : lang === "de" ? "de-CH" : "en-GB";
  const text = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(d);
  return lang === "fr" ? text.replace(/^1 /, "1er ") : text;
}

function countryName(code: string, lang: Lang): string | null {
  if (!/^[A-Z]{2}$/.test(code)) return null;
  try {
    return new Intl.DisplayNames([lang === "fr" ? "fr-CH" : lang === "de" ? "de-CH" : "en"], { type: "region" }).of(code) ?? null;
  } catch {
    return null;
  }
}

export function materialLabel(material: string | null, lang: Lang): string | null {
  if (!material) return null;
  const hit = MATERIALS[material.trim().toLowerCase()];
  return hit ? hit[lang] : null;
}

export function specRows(f: ProductFacts, c: GeneratedContent, lang: Lang): Array<[string, string]> {
  const L = LABELS[lang];
  const rows: Array<[string, string | null]> = [
    [L.brand!, f.brand],
    [L.model!, f.model],
    [L.colorway!, f.colorway],
    [L.style!, f.styleCode],
    [L.release!, f.releaseDate ? formatDate(f.releaseDate, lang) : null],
    [L.material!, materialLabel(c.upper_material, lang)],
    [L.made!, f.countryOfManufacture ? countryName(f.countryOfManufacture, lang) : null],
  ];
  return rows.filter((r): r is [string, string] => Boolean(r[1]));
}

/**
 * Page body: paragraphs, spec list, then the product questions. The questions are in the body
 * so that shoppers and assistants read them on the page and they are translated with it.
 * The colourway labels match what the theme's product schema looks for in the body.
 */
export function descriptionHtml(f: ProductFacts, c: GeneratedContent, lang: Lang): string {
  const parts = [c[lang].paragraphs.map((p) => `<p>${esc(p.trim())}</p>`).join("\n")];
  const sep = lang === "fr" ? " :" : ":";
  const specs = specRows(f, c, lang)
    .map(([k, v]) => `<li><strong>${esc(k)}${sep}</strong> ${esc(v)}</li>`)
    .join("\n");
  if (specs) parts.push(`<ul>\n${specs}\n</ul>`);
  const faq = c[lang].faq
    .filter((q) => q.question.trim() && q.answer.trim())
    .map((q) => `<p><strong>${esc(q.question.trim())}</strong><br>${esc(q.answer.trim())}</p>`)
    .join("\n");
  if (faq) parts.push(`<h3>${LABELS[lang].faq}</h3>\n${faq}`);
  return parts.join("\n");
}

/**
 * Alt text for image `index` (0-based) out of `total`. The first one describes the product
 * and is translated; the others are the product name and a position, the same in every language.
 */
export function imageAlt(f: ProductFacts, lang: LangContent, index: number, total: number): string {
  if (index === 0) return lang.image_description.trim().slice(0, 200);
  return `${f.title} – ${index + 1}/${total}`;
}

export type RenderedPage = {
  seoTitle: string;
  metaDescription: string;
  descriptionHtml: string;
  firstImageAlt: string;
  faq: Array<{ question: string; answer: string }>;
};

export function renderPage(f: ProductFacts, c: GeneratedContent, lang: Lang): RenderedPage {
  return {
    seoTitle: seoTitle(f, lang),
    metaDescription: c[lang].meta_description.trim(),
    descriptionHtml: descriptionHtml(f, c, lang),
    firstImageAlt: imageAlt(f, c[lang], 0, Math.max(1, f.imageCount)),
    faq: c[lang].faq,
  };
}
