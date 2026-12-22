/**
 * Automatic checks on a generated page. A page that fails is sent back once with
 * the list of problems; a second failure leaves the product untouched and listed.
 */
import { factsBlob, type ProductFacts } from "./facts";
import type { GeneratedContent, LangContent } from "./generate";
import { LANGS, type Lang } from "./render";

const STOP: Record<Lang, Set<string>> = {
  fr: new Set("le la les et avec de des pour une un est sur dans du en au qui se son sa ses".split(" ")),
  de: new Set("der die das und mit von für eine ein ist auf im den dem des zu sich aus wird".split(" ")),
  en: new Set("the and with of for a an is on in its this from to that by as it".split(" ")),
};

/** Brands that must not appear unless the facts mention them (colours such as "Off-White" then pass). */
const BRANDS = [
  "Nike", "Jordan", "adidas", "Yeezy", "New Balance", "ASICS", "Puma", "Reebok", "Converse", "Vans", "Salomon", "Hoka",
  "On Running", "UGG", "Crocs", "Birkenstock", "Timberland", "Dr. Martens", "Onitsuka Tiger", "Saucony", "Mizuno",
  "Supreme", "BAPE", "Stüssy", "Palace", "Off-White", "Fear of God", "Stone Island", "Moncler", "Carhartt",
  "The North Face", "Arc'teryx", "Patagonia", "Balenciaga", "Gucci", "Louis Vuitton", "Dior", "Prada", "Chanel", "Hermès",
  "Bottega Veneta", "Maison Margiela", "Rick Owens", "Comme des Garçons", "Sacai", "Undercover", "Travis Scott",
  "Kith", "Aimé Leon Dore", "JJJJound", "A Ma Maniére", "Corteiz", "Sp5der", "Denim Tears", "Chrome Hearts",
  "Gallery Dept", "Kaws", "Pop Mart", "LEGO", "Pokémon", "Casio", "Swatch", "Telfar", "Skims", "Lululemon",
  "Virgil Abloh", "Kanye", "Pharrell", "Tyler, the Creator", "Bad Bunny", "NOCTA", "Jacquemus", "Wales Bonner",
];

const FORBIDDEN: Array<[RegExp, string]> = [
  [/resell[\s-]?lausanne/i, "names the shop"],
  [/\b(chf|eur|usd)\b|[€$£]|\bfr\.\s?\d/i, "mentions a price or a currency"],
  [/\b(livraison|exp[eé]di|lieferung|versand|shipping|delivery|delivered)/i, "mentions delivery"],
  [/\b(retour gratuit|rückgabe|returns? policy|remboursement|refund)\b/i, "mentions returns"],
  [/\b(en stock|auf lager|in stock|rupture|ausverkauft|sold out)\b/i, "mentions stock"],
  [/\b(authentifi|authentiz|100\s?%|garanti|guarantee|verified)/i, "makes an authenticity or guarantee claim"],
  [/https?:\/\//i, "contains a link"],
  [/\b(informations? disponibles?|les faits|n'est pas précisé|ne précisent? |nicht angegeben|keine angaben|vorliegenden (angaben|informationen)|available (information|facts)|not specified|the facts|the photo|la photo|das foto|source text)/i, "talks about its own sources or about what is unknown"],
  [/!|ß/, "contains an exclamation mark or ß"],
];

function words(s: string): string[] {
  return s.toLowerCase().match(/[a-zà-öø-ÿœ']+/g) ?? [];
}

function langScore(text: string, lang: Lang): number {
  return words(text).filter((w) => STOP[lang].has(w)).length;
}

/** Lowercase, typographic quotes and spacing flattened, so "Pop!" and "Pop !" compare equal. */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+([!?:;%])/g, "$1")
    .replace(/\s+/g, " ");
}

function stripName(text: string, title: string): string {
  let out = text.replace(/\s+([!?:;%])/g, "$1");
  for (const part of [title, ...title.split(/\s+/).filter((w) => /[!%$€£]/.test(w))]) {
    out = out.split(part).join(" ");
  }
  return out;
}

function allText(l: LangContent): string {
  return [...l.paragraphs, l.meta_description, l.image_description, ...l.faq.flatMap((q) => [q.question, q.answer])].join(" \n ");
}

export function validateContent(f: ProductFacts, c: GeneratedContent): string[] {
  const problems: string[] = [];
  const blob = factsBlob(f);

  for (const lang of LANGS) {
    const l = c[lang];
    const text = allText(l);
    const body = l.paragraphs.join(" ");
    const n = words(body).length;

    if (l.paragraphs.length < 2 || l.paragraphs.length > 3) problems.push(`${lang}: ${l.paragraphs.length} paragraphs, expected 2 or 3`);
    if (n < 70 || n > 210) problems.push(`${lang}: ${n} words in the paragraphs, expected 90 to 170`);
    if (!norm(body).includes(norm(f.title))) problems.push(`${lang}: the full product name "${f.title}" is not in the paragraphs`);
    if (l.meta_description.length > 155) problems.push(`${lang}: meta description is ${l.meta_description.length} characters, maximum 150`);
    if (l.meta_description.length < 60) problems.push(`${lang}: meta description is too short`);
    if (l.faq.length < 2 || l.faq.length > 3) problems.push(`${lang}: ${l.faq.length} questions, expected 2 or 3`);
    if (/<[a-z][^>]*>/i.test(text)) problems.push(`${lang}: contains HTML`);

    const own = langScore(body, lang);
    for (const other of LANGS) {
      if (other !== lang && langScore(body, other) >= own) problems.push(`${lang}: the text reads as ${other}`);
    }
    // The product's own name may contain "100%", "!" or a currency sign: check the rest of the text.
    const withoutName = stripName(text, f.title);
    for (const [re, why] of FORBIDDEN) {
      const m = withoutName.match(re);
      if (m) problems.push(`${lang}: ${why} ("${m[0]}")`);
    }
    for (const brand of BRANDS) {
      // "off-white" in lowercase is a colour; the brand is written "Off-White".
      const flags = brand === "Off-White" ? "u" : "iu";
      const re = new RegExp(`(?<![\\p{L}-])${brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}-])`, flags);
      if (re.test(text) && !blob.includes(brand.toLowerCase())) problems.push(`${lang}: names "${brand}", which is not in the facts`);
    }
    for (const year of text.match(/\b(19[5-9]\d|20[0-4]\d)\b/g) ?? []) {
      if (!blob.includes(year)) problems.push(`${lang}: gives the year ${year}, which is not in the facts`);
    }
  }
  return [...new Set(problems)];
}
