/**
 * Which GOAT product a StockX product is: the same style id, and nothing else will do (Théo, 2026-12-28: « que ça soit
 * lié au bon produit »). Checked that day on 1,046 pairs of products with the same style id: all the same product.
 * The brand or the words of the name are a second look for the rare style id two brands would share.
 *
 * Pure. Reading GOAT and storing the links: pckt/goatPrices.ts.
 */
export type GoatHit = {
  id: number;
  sku: string | null;
  title: string | null;
  brand: string | null;
  slug: string | null;
  model?: string | null;
  lowest_ask?: number | null;
  /** sneakers, boots, sandals, tops, bottoms, outerwear… */
  product_type?: string | null;
};
export type StyleProduct = { kickdbProductId: string; styleId: string | null; name: string | null; brand: string | null; gender: string | null };

/** "DZ5485-612" and "DZ5485 612" are the same reference. */
export const skuKey = (s: string | null | undefined): string => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Shorter references ("1460", "990") name a model, not one product. */
const MIN_SKU = 5;

/** The references of a StockX style id as GOAT spells them: "DZ2944-600/DZ2945-600" → ["DZ2944 600", "DZ2945 600"]. */
export function goatSkusOf(styleId: string | null | undefined): string[] {
  const parts = String(styleId ?? "")
    .split("/")
    .map((s) => s.trim().replace(/-/g, " ").replace(/\s+/g, " "))
    .filter((s) => skuKey(s).length >= MIN_SKU && !/["\\]/.test(s));
  return [...new Set(parts)];
}

/**
 * Brands GOAT lists in British or Italian sizes: its "8" is not our US 8. Left out until their charts are written.
 * (Prada, Gucci, Louis Vuitton and Dr. Martens seen in British sizes on 2026-12-28.)
 */
const OTHER_SIZES = new Set(
  [
    "prada", "miumiu", "gucci", "louisvuitton", "dior", "christiandior", "burberry", "versace", "valentino", "valentinogaravani", "givenchy", "fendi", "bottegaveneta",
    "saintlaurent", "yvessaintlaurent", "ysl", "christianlouboutin", "louboutin", "hermes", "loewe", "lanvin", "celine", "chanel", "balenciaga", "alexandermcqueen", "maisonmargiela",
    "margiela", "mm6maisonmargiela", "goldengoose", "commonprojects", "rickowens", "rickowensdrkshdw", "jimmychoo", "tods", "churchs", "moncler", "dolcegabbana", "loropiana", "amiri",
    "offwhite", "palmangels", "drmartens", "drmarten", "birkenstock", "marni", "acnestudios", "jilsander", "balmain", "zegna", "ferragamo", "salvatoreferragamo", "berluti",
  ]
);
export function brandInOtherSizes(brand: string | null | undefined): boolean {
  return OTHER_SIZES.has(skuKey(brand));
}

const LOOSE = new Set("the a an of and x with for in wmns women womens s mens men gs ps td us".split(" "));
const words = (s: string | null | undefined): Set<string> =>
  new Set(String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w && !LOOSE.has(w)));

/** Share of the shorter name's words found in the other one. */
export function nameOverlap(a: string | null | undefined, b: string | null | undefined): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  return [...x].filter((w) => y.has(w)).length / Math.min(x.size, y.size);
}

function sameBrand(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = skuKey(a);
  const y = skuKey(b);
  return Boolean(x && y) && (x.includes(y) || y.includes(x));
}

/** StockX sells these apart from the plain pair under the same reference; GOAT only says so in the name, if at all. */
const EDITION = /\bspecial (?:\w+ )?(?:box|gift|packag\w*)|\bfriends (?:&|and) family\b|\bf&f\b|\bsample\b|\bsigned\b|\bautograph\w*|\bopened packag\w*|\bgame worn\b|\breplacement box\b|\bedition of \d+|\(1st release|\bdamaged\b/i;
const SET = /\b(?:set|tracksuit|bundle)\b/i;
const PACK = /\b(?:[2-9]|1[0-2])[- ]?(?:pack|pairs)\b|\bpack of (?:[2-9]|1[0-2])\b|\btri-?pack\b/i;
const WIDTH = /\b(?:extra wide|wide|[24]e|narrow)\b/i;
const FOOTWEAR = /sneaker|shoe|boot|sandal|slide|clog|loafer|heel|flat|mule|slipper/i;

/**
 * One reference, two articles: a « hoodie & joggers set » carries the hoodie's reference (GOAT sells the hoodie alone),
 * a « special box » the plain pair's. Seen on 2026-12-28. Both names must say the same thing.
 */
export function sameArticle(ourName: string | null | undefined, hit: GoatHit, references: number): boolean {
  const ours = String(ourName ?? "");
  const theirs = String(hit.title ?? "");
  if (EDITION.test(ours) && !EDITION.test(theirs)) return false;
  if (SET.test(ours) !== SET.test(theirs) || PACK.test(ours) !== PACK.test(theirs)) return false;
  if (WIDTH.test(ours) !== WIDTH.test(theirs)) return false;
  // Two references are twins for shoes (the Asian "EP" version), two pieces of clothing for the rest.
  return references < 2 || FOOTWEAR.test(String(hit.product_type ?? ""));
}

const WOMEN = /\b(wmns|women'?s?)\b/i;

export type LinkChoice = { status: "LINKED"; hit: GoatHit } | { status: "NOT_FOUND" | "OTHER_PRODUCT"; hit: null };

/**
 * The GOAT product among search rows. Two references for one StockX product (the "EP" twin) are the same shoe for StockX:
 * the one in our size chart, with a pair on sale, cheapest first.
 */
export function chooseGoatHit(p: StyleProduct, hits: GoatHit[]): LinkChoice {
  const wanted = new Set(goatSkusOf(p.styleId).map(skuKey));
  const same = [...new Map(hits.filter((h) => wanted.has(skuKey(h.sku))).map((h) => [h.id, h])).values()];
  if (!same.length) return { status: "NOT_FOUND", hit: null };
  const sure = same.filter((h) => (sameBrand(p.brand, h.brand) || nameOverlap(p.name, `${h.title ?? ""} ${h.model ?? ""}`) >= 0.25) && sameArticle(p.name, h, wanted.size));
  if (!sure.length) return { status: "OTHER_PRODUCT", hit: null };
  const women = String(p.gender ?? "").toLowerCase() === "women";
  const rank = (h: GoatHit) => {
    const chart = WOMEN.test(`${h.title ?? ""} ${String(h.slug ?? "").replace(/-/g, " ")}`) === women ? 0 : 2;
    return chart + (Number(h.lowest_ask) > 0 ? 0 : 1);
  };
  return { status: "LINKED", hit: [...sure].sort((a, b) => rank(a) - rank(b) || Number(a.lowest_ask ?? 0) - Number(b.lowest_ask ?? 0) || a.id - b.id)[0]! };
}
