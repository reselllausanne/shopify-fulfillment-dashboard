/**
 * Second opinion on a barcode the catalogue (StockX / KickDB) already names: a wrong GTIN on StockX happens
 * (Sprayground 195029044439 is « Shark Central Rose » there, « Shark Central Saturdays » on the shops that sell it).
 * Barcodes.gg is no second opinion: it copies StockX. Google is: one search for the exact code, and the pages that
 * quote it must name the same model (its style code, or every distinctive word of its name).
 *
 * Read-only and never blocking: the scan is answered from the database first; this runs after, in the background,
 * and only adds a warning. The network call is injected by the API layer (the module calls no network itself).
 */

export type WebResult = { link: string; title?: string; snippet?: string; isShopping?: boolean };
export type WebSearch = (query: string) => Promise<WebResult[]>;

export type SecondOpinionExpected = { name: string; styleCode?: string | null; brand?: string | null };

export type SecondOpinion = {
  /** CONFIRMED: Google pages quoting this code name the same model. DOUBT: they name another one. UNVERIFIED: nothing usable. */
  verdict: "CONFIRMED" | "DOUBT" | "UNVERIFIED";
  /** Title of the page that quotes the code, as Google shows it (the operator compares it with the box). */
  webTitle: string | null;
  /** Words of the expected name missing from that page (DOUBT only). */
  missing: string[];
  /** OFF: no search configured. ERROR: the search failed. */
  search: "OK" | "OFF" | "ERROR";
};

const SKIP_HOST = /(?:^|\.)(google|facebook|instagram|pinterest|youtube|tiktok|duckduckgo|bing|yahoo)\./i;
const NON_LATIN = /[Ͱ-ϿЀ-ӿ֐-ۿ฀-๿぀-ヿ㐀-鿿가-힯]/;
const DIRECTORY_TITLE =/\b(?:upc|ean|gtin|barcode)\s*(?:codes?|lookup|search|scanner)\b/i;

/** Words that do not tell two models apart (product kind, gender, plain colours, filler). */
const GENERIC = new Set([
  "the", "and", "with", "for", "von", "pour", "avec",
  "backpack", "bag", "bags", "tote", "duffle", "crossbody", "pack",
  "shoe", "shoes", "sneaker", "sneakers", "trainer", "trainers", "boot", "boots",
  "low", "mid", "high", "top", "men", "mens", "women", "womens", "wmns", "kids", "youth", "unisex",
  "black", "white", "grey", "gray", "multicolor", "multi", "color", "colour",
]);

/** GTIN spellings seen on pages: as scanned, without leading zeros, 12 / 13 / 14 digits. */
export function gtinSpellings(gtin: string): string[] {
  const d = String(gtin ?? "").replace(/\D/g, "");
  if (!d) return [];
  const stripped = d.replace(/^0+/, "");
  const out = new Set<string>([d]);
  for (const len of [12, 13, 14]) if (stripped.length <= len) out.add(stripped.padStart(len, "0"));
  return [...out];
}

const alnum = (v: string | null | undefined) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

function words(v: string | null | undefined): string[] {
  return String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w));
}

/** The words that make this model this model: its name minus the brand and generic words. */
export function distinctiveWords(expected: SecondOpinionExpected): string[] {
  const brand = new Set(words(expected.brand));
  return [...new Set(words(expected.name))].filter((w) => !GENERIC.has(w) && !brand.has(w));
}

/** Pure verdict from the search results (exported for tests). */
export function judgeSecondOpinion(gtin: string, expected: SecondOpinionExpected, results: WebResult[]): Omit<SecondOpinion, "search"> {
  const spellings = gtinSpellings(gtin);
  const quoting = results.filter((r) => {
    try {
      if (SKIP_HOST.test(new URL(r.link).hostname)) return false;
    } catch {
      return false;
    }
    if (DIRECTORY_TITLE.test(r.title ?? "")) return false;
    const text = `${r.title ?? ""} ${r.snippet ?? ""} ${safeDecode(r.link)}`;
    return spellings.some((s) => text.includes(s));
  });
  if (quoting.length === 0) return { verdict: "UNVERIFIED", webTitle: null, missing: [] };

  const texts = quoting.map((r) => `${r.title ?? ""} ${r.snippet ?? ""} ${safeDecode(r.link)}`);
  const style = alnum(expected.styleCode);
  if (style.length >= 5 && texts.some((t) => alnum(t).includes(style))) return { verdict: "CONFIRMED", webTitle: quoting[0].title ?? null, missing: [] };

  const wanted = distinctiveWords(expected);
  if (wanted.length === 0) return { verdict: "UNVERIFIED", webTitle: quoting[0].title ?? null, missing: [] };
  let best = { index: 0, missing: wanted };
  texts.forEach((t, index) => {
    const have = new Set(words(t));
    const missing = wanted.filter((w) => !have.has(w));
    if (missing.length < best.missing.length) best = { index, missing };
  });
  // Every distinctive word on one page: same model. One word missing out of many is wording, not another model.
  if (best.missing.length === 0 || (wanted.length >= 5 && best.missing.length === 1)) {
    return { verdict: "CONFIRMED", webTitle: quoting[best.index].title ?? null, missing: [] };
  }
  // A page in another script (Japanese, Russian…) writes the colour in its own words: one word short proves nothing.
  if (best.missing.length === 1 && wanted.length >= 3 && NON_LATIN.test(texts[best.index])) {
    return { verdict: "UNVERIFIED", webTitle: quoting[best.index].title ?? null, missing: [] };
  }
  return { verdict: "DOUBT", webTitle: quoting[best.index].title ?? null, missing: best.missing };
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

let webSearch: WebSearch | null = null;
export function setSecondOpinionSearch(fn: WebSearch | null): void {
  webSearch = fn;
}

/** One Google answer per code is enough for a day (the pages do not change), and a code scanned twice costs one call. */
const TTL_MS = 24 * 60 * 60_000;
const MAX_CACHE = 2_000;
const cache = new Map<string, { at: number; results: WebResult[] }>();
const inflight = new Map<string, Promise<WebResult[]>>();

async function searchOnce(gtin: string): Promise<WebResult[]> {
  const hit = cache.get(gtin);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.results;
  const running = inflight.get(gtin);
  if (running) return running;
  const search = webSearch as WebSearch;
  const work = search(`"${gtin}"`)
    .then((results) => {
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
      cache.set(gtin, { at: Date.now(), results });
      return results;
    })
    .finally(() => inflight.delete(gtin));
  inflight.set(gtin, work);
  return work;
}

export async function secondOpinion(rawGtin: string, expected: SecondOpinionExpected): Promise<SecondOpinion> {
  const gtin = String(rawGtin ?? "").replace(/\D/g, "");
  if (gtin.length < 8 || gtin.length > 14 || !String(expected.name ?? "").trim()) return { verdict: "UNVERIFIED", webTitle: null, missing: [], search: "OK" };
  if (!webSearch) return { verdict: "UNVERIFIED", webTitle: null, missing: [], search: "OFF" };
  try {
    const results = await searchOnce(gtin);
    return { ...judgeSecondOpinion(gtin, expected, results), search: "OK" };
  } catch (error) {
    console.warn("[WAREHOUSE][GTIN-2ND] search failed", error instanceof Error ? error.message : String(error));
    return { verdict: "UNVERIFIED", webTitle: null, missing: [], search: "ERROR" };
  }
}
