/**
 * Vinted monitor — pure rules (no database, no network): reading a Vinted search row, the filters of a watch,
 * the profit estimate, the links, and what a pasted URL means. Tested in core.test.ts.
 */
import { foreignLanguage } from "./language";

export const VINTED_REGIONS: Record<string, { domain: string; label: string }> = {
  FR: { domain: "www.vinted.fr", label: "France" },
  BE: { domain: "www.vinted.be", label: "Belgique" },
  LU: { domain: "www.vinted.lu", label: "Luxembourg" },
  DE: { domain: "www.vinted.de", label: "Allemagne" },
  AT: { domain: "www.vinted.at", label: "Autriche" },
  IT: { domain: "www.vinted.it", label: "Italie" },
  ES: { domain: "www.vinted.es", label: "Espagne" },
  NL: { domain: "www.vinted.nl", label: "Pays-Bas" },
  PT: { domain: "www.vinted.pt", label: "Portugal" },
  PL: { domain: "www.vinted.pl", label: "Pologne" },
  UK: { domain: "www.vinted.co.uk", label: "Royaume-Uni" },
};

export function regionOf(raw: unknown): string {
  const r = String(raw ?? "").trim().toUpperCase();
  return VINTED_REGIONS[r] ? r : "FR";
}

export function vintedDomain(region: string): string {
  return (VINTED_REGIONS[regionOf(region)] ?? VINTED_REGIONS.FR!).domain;
}

export function vintedItemUrl(region: string, path: string): string {
  return `https://${vintedDomain(region)}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Vinted's own "buy now" page for a listing: opens the checkout when she is logged in. */
export function vintedCheckoutUrl(region: string, itemId: string): string {
  return `https://${vintedDomain(region)}/transaction/buy/new?source_screen=item&transaction%5Bitem_id%5D=${encodeURIComponent(itemId)}`;
}

export type ConditionCode = "NEW_TAGS" | "NEW" | "VERY_GOOD" | "GOOD" | "FAIR";

export const CONDITIONS: Array<{ code: ConditionCode; label: string }> = [
  { code: "NEW_TAGS", label: "Neuf avec étiquette" },
  { code: "NEW", label: "Neuf sans étiquette" },
  { code: "VERY_GOOD", label: "Très bon état" },
  { code: "GOOD", label: "Bon état" },
  { code: "FAIR", label: "Satisfaisant" },
];

/** Lower case, no accents, single spaces. */
export function fold(text: unknown): string {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** The searches are made in French, so the condition comes back in French. */
export function conditionCodeOf(label: unknown): ConditionCode | null {
  const t = fold(label);
  if (!t) return null;
  if (t.includes("neuf avec")) return "NEW_TAGS";
  if (t.includes("neuf sans") || t === "neuf") return "NEW";
  if (t.includes("tres bon")) return "VERY_GOOD";
  if (t.includes("bon etat")) return "GOOD";
  if (t.includes("satisfaisant")) return "FAIR";
  return null;
}

export type VintedListing = {
  itemId: string;
  title: string;
  brand: string | null;
  sizeLabel: string | null;
  conditionLabel: string | null;
  conditionCode: ConditionCode | null;
  price: number;
  totalPrice: number;
  currency: string;
  photoUrl: string | null;
  path: string;
  sellerLogin: string | null;
  sellerBusiness: boolean;
  promoted: boolean;
};

function num(v: unknown): number | null {
  const text = String(v ?? "").trim().replace(",", ".");
  if (!text) return null; // Number("") is 0: an absent price must not read as free
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** One row of the Vinted search as pckt returns it → what the monitor keeps. Null when unusable. */
export function parseSearchItem(raw: Record<string, unknown>): VintedListing | null {
  const id = raw.id;
  const itemId = typeof id === "number" || typeof id === "string" ? String(id) : "";
  const title = String(raw.title ?? "").trim();
  const priceObj = (raw.price ?? {}) as Record<string, unknown>;
  const totalObj = (raw.total_item_price ?? {}) as Record<string, unknown>;
  const price = num(priceObj.amount);
  if (!/^\d+$/.test(itemId) || !title || price === null) return null;
  const total = num(totalObj.amount) ?? price;
  const box = (raw.item_box ?? {}) as Record<string, unknown>;
  const parts = String(box.second_line ?? "")
    .split("·")
    .map((p) => p.trim())
    .filter(Boolean);
  let conditionLabel: string | null = null;
  let conditionCode: ConditionCode | null = null;
  const others: string[] = [];
  for (const part of parts) {
    const code = conditionCodeOf(part);
    if (code && !conditionCode) {
      conditionCode = code;
      conditionLabel = part;
    } else others.push(part);
  }
  const photo = (raw.photo ?? (Array.isArray(raw.photos) ? raw.photos[0] : null) ?? {}) as Record<string, unknown>;
  const user = (raw.user ?? {}) as Record<string, unknown>;
  const path = String(raw.url ?? "").trim() || `/items/${itemId}`;
  return {
    itemId,
    title,
    brand: String(box.first_line ?? "").trim() || null,
    sizeLabel: others[0] ?? null,
    conditionLabel,
    conditionCode,
    price,
    totalPrice: total,
    currency: String(totalObj.currency_code ?? priceObj.currency_code ?? "EUR"),
    photoUrl: String(photo.url ?? photo.full_size_url ?? "").trim() || null,
    path: path.startsWith("http") ? new URL(path).pathname : path,
    sellerLogin: String(user.login ?? "").trim() || null,
    sellerBusiness: user.business === true,
    promoted: raw.promoted === true,
  };
}

/** "42,5" → "42.5", "EU 42" → "42", "m" → "M". */
export function normSize(raw: unknown): string {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/,/g, ".")
    .replace(/\b(EU|EUR|FR|TAILLE|T\.)\b/g, "")
    .replace(/\s+/g, "")
    .trim();
}

/** A Vinted size can hold several labels ("M / 38 / 10"): each of them counts. */
export function sizeTokens(label: unknown): string[] {
  return String(label ?? "")
    .split("/")
    .map(normSize)
    .filter(Boolean);
}

/** ANY = everything Vinted returns | SOME = the main word (the first one) is in the title | ALL = every word. */
export type MatchMode = "ANY" | "SOME" | "ALL";

export function matchModeOf(raw: unknown): MatchMode {
  const m = String(raw ?? "").toUpperCase();
  return m === "ANY" || m === "ALL" ? m : "SOME";
}

export type WatchRules = {
  query: string;
  matchMode: MatchMode;
  excludeWords: string[];
  sizes: string[];
  conditions: string[];
  minPrice: number | null;
  maxPrice: number | null;
};

function words(text: string): string[] {
  return fold(text)
    .split(/[^a-z0-9.]+/)
    .filter((w) => w.length > 0);
}

/** Small words that say nothing about the item ("botte à talon plat" → botte, talon, plat). */
const STOPWORDS = new Set(["a", "au", "aux", "de", "des", "du", "d", "en", "et", "le", "la", "les", "l", "un", "une", "pour", "avec", "sans", "ou", "the", "and", "of", "for", "with"]);

export function meaningfulWords(text: string): string[] {
  const all = words(text);
  const kept = all.filter((w) => !STOPWORDS.has(w));
  return kept.length > 0 ? kept : all;
}

function singular(w: string): string {
  return w.length > 3 && (w.endsWith("s") || w.endsWith("x")) ? w.slice(0, -1) : w;
}

/** One letter added, removed or changed ("moccassin" ~ "mocassin"). Only for words long enough to mean it. */
function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  return long.length === short.length ? long.slice(i + 1) === short.slice(i + 1) : long.slice(i + 1) === short.slice(i);
}

/** Is the word in the text? Plural and a one-letter typo count. */
export function hasWord(hay: string[], word: string): boolean {
  const w = singular(word);
  return hay.some((h) => nearlySame(singular(h), w));
}

/**
 * The searches one line stands for: "doudoune/puffer ralph lauren" = "doudoune ralph lauren" and "puffer ralph lauren"
 * (a slash glued to a word swaps that word); "sac cuir / the genuine leather" = two separate searches (a slash with
 * a space on both sides). At most 4, each one is a Vinted call at every check.
 */
export function expandQueries(raw: string): string[] {
  const text = String(raw ?? "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/(\S)\/\s+(?=\S)/g, "$1/")
    .replace(/(\S)\s+\/(?=\S)/g, "$1/")
    .replace(/\s+/g, " ")
    .trim();
  const out: string[] = [];
  for (const phrase of text.split(" / ")) {
    let variants: string[] = [""];
    for (const token of phrase.split(" ").filter(Boolean)) {
      const options = token.split("/").map((t) => t.trim()).filter(Boolean);
      if (options.length === 0) continue;
      variants = variants.flatMap((v) => options.map((o) => `${v} ${o}`.trim())).slice(0, 4);
    }
    for (const v of variants) {
      const q = v.toLowerCase();
      if (q.length >= 2 && !out.includes(q)) out.push(q);
    }
  }
  return out.slice(0, 4);
}

function matchesWords(listing: VintedListing, query: string, mode: MatchMode): boolean {
  if (mode === "ANY") return true;
  const title = words(listing.title);
  const brand = words(listing.brand ?? "");
  const both = [...title, ...brand];
  for (const alt of expandQueries(query)) {
    const wanted = meaningfulWords(alt);
    if (wanted.length === 0) continue;
    if (mode === "ALL") {
      if (wanted.every((w) => hasWord(both, w))) return true;
      continue;
    }
    // SOME: the main word of the search, its first one ("botte cavalière" → botte), is in the title. Vinted's own
    // search is loose (same kind of item in any language, any item of a named brand): this keeps what she named and
    // drops the rest. When every word is the listing's brand ("ugg", "the genuine leather") the brand is enough.
    const beyondBrand = wanted.filter((w) => !hasWord(brand, w));
    if (beyondBrand.length === 0) return true;
    if (hasWord(title, beyondBrand[0]!)) return true;
  }
  return false;
}

/** Why a listing is refused by the watch, or null when it passes. */
export function refusal(listing: VintedListing, rules: WatchRules): string | null {
  if (!matchesWords(listing, rules.query, rules.matchMode)) return "mots absents";
  // Vinted France also lists sellers abroad: their title in another language gives them away (Théo, 12-23).
  const abroad = foreignLanguage(listing.title, [listing.brand ?? "", rules.query]);
  if (abroad) return `vendeur à l'étranger (${abroad})`;
  const hay = ` ${words(`${listing.title} ${listing.brand ?? ""}`).join(" ")} `;
  for (const ex of rules.excludeWords) {
    const w = words(ex).join(" ");
    if (w && hay.includes(` ${w} `)) return `mot exclu: ${w}`;
  }
  if (rules.sizes.length > 0) {
    const wanted = new Set(rules.sizes.map(normSize).filter(Boolean));
    const got = sizeTokens(listing.sizeLabel);
    if (!got.some((t) => wanted.has(t))) return "taille";
  }
  if (rules.conditions.length > 0) {
    if (!listing.conditionCode || !rules.conditions.includes(listing.conditionCode)) return "état";
  }
  if (rules.minPrice !== null && listing.totalPrice < rules.minPrice) return "prix trop bas";
  if (rules.maxPrice !== null && listing.totalPrice > rules.maxPrice) return "prix trop haut";
  return null;
}

const CATEGORY_HINTS: Array<[string, string[]]> = [
  ["Chaussures", ["botte", "bottine", "boots", "boot", "mocassin", "moccassin", "ugg", "chaussure", "basket", "sneaker", "escarpin", "sandale", "derby", "santiag"]],
  ["Sacs", ["sac", "pochette", "cabas", "besace", "bag"]],
  ["Vêtements", ["doudoune", "puffer", "veste", "manteau", "pull", "jean", "robe", "blouson", "trench", "chemise", "gilet", "polaire", "pantalon", "jupe", "sweat", "parka"]],
];

/** A category for a new search, from its first telling word; null when nothing tells. */
export function guessCategory(query: string): string | null {
  const w = words(query);
  for (const [category, hints] of CATEGORY_HINTS) {
    if (hints.some((h) => hasWord(w, h))) return category;
  }
  return null;
}

/** A pasted note → one search per line: bullets, numbering and parentheses dropped ("– Veste en cuir (unisexe)"). */
export function searchLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw
      .replace(/^\s*(?:[-–—•*·▪◦]+|\d+[.)])\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    const key = line.toLowerCase();
    if (line.length >= 2 && !out.some((o) => o.toLowerCase() === key)) out.push(line);
  }
  return out;
}

export type RefPrices = {
  /** StockX market (CH, FR…) or "VINTED" when the reference is the usual price of the search itself. */
  market: string;
  currency: string;
  fetchedAt: string;
  /** EU size → lowest ask (StockX only). */
  bySize: Record<string, number>;
  /** StockX: median of the sizes that have an ask. Vinted: median price of the comparable listings. */
  fallback: number | null;
  /** Vinted only: the comparable listings the median is made of, [listing id, price], newest last. */
  sample?: Array<[string, number]>;
};

/** Under this number of comparable listings a "usual price" means nothing. */
export const VINTED_MIN_SAMPLE = 8;
const VINTED_MAX_SAMPLE = 200;

/**
 * The usual Vinted price of a search: median price (buyer protection included) of the listings that pass the
 * watch's filters, price bounds aside. The sample grows poll after poll (each listing counted once, last 200).
 */
export function vintedMarketRef(prev: RefPrices | null, listings: Array<Pick<VintedListing, "itemId" | "totalPrice">>, currency: string, now: Date): RefPrices {
  const sample = new Map<string, number>(prev?.market === "VINTED" ? prev.sample ?? [] : []);
  for (const l of [...listings].sort((a, b) => (a.itemId.length - b.itemId.length) || a.itemId.localeCompare(b.itemId))) {
    if (l.totalPrice > 0) {
      sample.delete(l.itemId);
      sample.set(l.itemId, l.totalPrice);
    }
  }
  const kept = Array.from(sample.entries()).slice(-VINTED_MAX_SAMPLE);
  return {
    market: "VINTED",
    currency,
    fetchedAt: now.toISOString(),
    bySize: {},
    fallback: kept.length >= VINTED_MIN_SAMPLE ? median(kept.map(([, p]) => p)) : null,
    sample: kept,
  };
}

export function median(values: number[]): number | null {
  const v = values.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : Math.round(((v[mid - 1]! + v[mid]!) / 2) * 100) / 100;
}

/** StockX product (pckt catalog shape) → reference prices per EU size. Lowest ask over the lanes that have one. */
export function refPricesFromStockx(
  product: { variants?: Array<{ sizes?: Array<{ size: string; type: string }>; base_size?: string; price?: Array<{ lowest_ask: number }> }> },
  market: string,
  currency: string,
  now: Date
): RefPrices {
  const bySize: Record<string, number> = {};
  for (const v of product.variants ?? []) {
    const asks = (v.price ?? []).map((l) => Number(l.lowest_ask)).filter((n) => Number.isFinite(n) && n > 0);
    if (asks.length === 0) continue;
    const ask = Math.min(...asks);
    const eu = (v.sizes ?? []).find((s) => fold(s.type) === "eu");
    const key = normSize(eu ? eu.size : v.base_size);
    if (key) bySize[key] = ask;
  }
  return { market, currency, fetchedAt: now.toISOString(), bySize, fallback: median(Object.values(bySize)) };
}

export type ResaleRules = {
  resaleMode: string;
  resalePrice: number | null;
  resalePercent: number;
  minProfit: number | null;
  refPrices: RefPrices | null;
};

export type Estimate = { refPrice: number | null; refCurrency: string | null; refBySize: boolean; profit: number | null };

/**
 * Estimated profit of one listing: reference × share kept − (Vinted price with protection + shipping), all in the
 * resale currency. `eurToResale` converts the listing currency (EUR) into it (1 when both are EUR).
 */
export function estimate(
  listing: Pick<VintedListing, "totalPrice" | "sizeLabel">,
  rules: ResaleRules,
  ctx: { resaleCurrency: string; eurToResale: number; shippingEur: number }
): Estimate {
  let ref: number | null = null;
  let bySize = false;
  let currency = ctx.resaleCurrency;
  if (rules.resaleMode === "MANUAL") {
    ref = rules.resalePrice;
  } else if (rules.resaleMode === "VINTED") {
    if (rules.refPrices?.market === "VINTED") {
      ref = rules.refPrices.fallback;
      currency = rules.refPrices.currency || currency;
    }
  } else if (rules.resaleMode === "STOCKX" && rules.refPrices) {
    currency = rules.refPrices.currency || currency;
    for (const t of sizeTokens(listing.sizeLabel)) {
      const hit = rules.refPrices.bySize[t];
      if (hit && hit > 0) {
        ref = hit;
        bySize = true;
        break;
      }
    }
    if (ref === null) ref = rules.refPrices.fallback;
  }
  if (ref === null || !(ref > 0)) return { refPrice: null, refCurrency: null, refBySize: false, profit: null };
  // The usual Vinted price is already in the listing currency: nothing to convert in that mode.
  const rate = rules.resaleMode === "VINTED" ? 1 : ctx.eurToResale;
  const cost = (listing.totalPrice + ctx.shippingEur) * rate;
  const profit = Math.round((ref * (rules.resalePercent / 100) - cost) * 100) / 100;
  return { refPrice: ref, refCurrency: currency, refBySize: bySize, profit };
}

/** A listing is kept when the watch has no price reference, or when its profit reaches the minimum asked. */
export function isWorthIt(est: Estimate, rules: ResaleRules): boolean {
  if (rules.resaleMode === "NONE") return true;
  if (est.profit === null) return false;
  return est.profit >= (rules.minProfit ?? 0);
}

export type ParsedInput =
  | { kind: "vinted-item"; region: string; itemId: string; url: string }
  | { kind: "vinted-search"; region: string; query: string; maxPrice: number | null; minPrice: number | null; url: string; ignoredFilters: boolean }
  | { kind: "stockx"; slug: string; url: string }
  | { kind: "text"; query: string };

function regionOfHost(host: string): string | null {
  const h = host.toLowerCase().replace(/^www\./, "");
  for (const [code, r] of Object.entries(VINTED_REGIONS)) {
    if (r.domain.replace(/^www\./, "") === h) return code;
  }
  return /(^|\.)vinted\.[a-z.]+$/.test(h) ? "FR" : null;
}

/** What she pasted: a Vinted listing, a Vinted search, a StockX product, or plain words. */
export function parseInput(raw: string): ParsedInput {
  const text = String(raw ?? "").trim();
  const m = text.match(/https?:\/\/[^\s]+/i);
  if (!m) return { kind: "text", query: text.replace(/\s+/g, " ") };
  let url: URL;
  try {
    url = new URL(m[0]);
  } catch {
    return { kind: "text", query: text };
  }
  const host = url.hostname.toLowerCase();
  const region = regionOfHost(host);
  if (region) {
    const item = url.pathname.match(/\/items\/(\d+)/);
    if (item) return { kind: "vinted-item", region, itemId: item[1]!, url: url.toString() };
    const q = (url.searchParams.get("search_text") ?? "").trim();
    const known = new Set(["search_text", "price_to", "price_from", "currency", "order", "page", "time", "search_id"]);
    const ignored = Array.from(url.searchParams.keys()).some((k) => !known.has(k));
    return {
      kind: "vinted-search",
      region,
      query: q,
      maxPrice: num(url.searchParams.get("price_to")),
      minPrice: num(url.searchParams.get("price_from")),
      url: url.toString(),
      ignoredFilters: ignored,
    };
  }
  if (/(^|\.)stockx\.com$/.test(host)) {
    const segs = url.pathname.split("/").filter(Boolean).filter((s) => !/^[a-z]{2}(-[a-z]{2})?$/i.test(s));
    const slug = segs[segs.length - 1] ?? "";
    if (slug && !["search", "buy", "sell"].includes(slug)) return { kind: "stockx", slug, url: url.toString() };
  }
  return { kind: "text", query: text.replace(m[0], "").replace(/\s+/g, " ").trim() };
}

/** A search made from a product title: drop years, parentheses and filler so Vinted sellers' titles can match. */
export function queryFromTitle(title: string): string {
  return String(title ?? "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/\b(retro|og|sp|qs|prm|premium|women'?s|wmns|men'?s|gs|ps|td)\b/gi, " ")
    .replace(/[^\p{L}\p{N}. ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 6)
    .join(" ");
}

/**
 * Seconds between two checks of one search so that all active searches stay within the daily call budget, the
 * budget being spent over the hours the monitor is awake.
 */
export function pollIntervalSec(activeQueries: number, maxPollsPerDay: number, minSec = 120, awakeHours = 24): number {
  if (activeQueries <= 0) return minSec;
  const budget = Math.max(1, maxPollsPerDay);
  const awake = Math.min(24, Math.max(1, awakeHours)) * 3600;
  return Math.max(minSec, Math.ceil((awake * activeQueries) / budget));
}

/** Quiet hours "1-7" = from 01:00 to 07:00, Paris time, nothing is checked. Null = never quiet. */
export function parseQuietHours(raw: unknown): { from: number; to: number } | null {
  const m = String(raw ?? "").trim().match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  return from >= 0 && from < 24 && to >= 0 && to <= 24 && from !== to ? { from, to: to % 24 } : null;
}

export function quietLength(q: { from: number; to: number } | null): number {
  if (!q) return 0;
  return q.to > q.from ? q.to - q.from : 24 - q.from + q.to;
}

export function isQuiet(now: Date, q: { from: number; to: number } | null): boolean {
  if (!q) return false;
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).format(now));
  return q.to > q.from ? hour >= q.from && hour < q.to : hour >= q.from || hour < q.to;
}

export function zurichDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * Vinted gives no upload time in its search, but listing ids grow with time (one counter for the whole site). The
 * monitor learns how fast from its own checks: each check gives (time, highest id seen). The highest ids over time
 * draw the "id clock"; a listing's age = (id now − its id) ÷ ids per hour.
 */
export type IdClock = { samples: Array<[number, string]> };

/** Measured 2026-12-20 (uncached searches, a few minutes apart): ~750k to 1M new ids an hour. Used until the clock has learned. */
export const DEFAULT_IDS_PER_HOUR = 800_000;
const CLOCK_KEEP_MS = 3 * 86_400_000;

export function addClockSample(clock: IdClock | null, atMs: number, maxId: string): IdClock {
  const samples = (clock?.samples ?? []).filter(([t]) => atMs - t < CLOCK_KEEP_MS);
  samples.push([atMs, maxId]);
  samples.sort((a, b) => a[0] - b[0]);
  return { samples: samples.slice(-600) };
}

/** Highest id of each hour: a quiet search's newest listing can be days old, the hour's best one is close to "now". */
function hourlyPeaks(clock: IdClock | null): Array<[number, bigint]> {
  const byHour = new Map<number, [number, bigint]>();
  for (const [t, raw] of clock?.samples ?? []) {
    let id: bigint;
    try {
      id = BigInt(raw);
    } catch {
      continue;
    }
    const h = Math.floor(t / 3_600_000);
    const cur = byHour.get(h);
    if (!cur || id > cur[1]) byHour.set(h, [t, id]);
  }
  return Array.from(byHour.values()).sort((a, b) => a[0] - b[0]);
}

export function idsPerHour(clock: IdClock | null): number {
  const peaks = hourlyPeaks(clock);
  if (peaks.length < 3) return DEFAULT_IDS_PER_HOUR;
  const [t0, id0] = peaks[0]!;
  const [t1, id1] = peaks[peaks.length - 1]!;
  const hours = (t1 - t0) / 3_600_000;
  if (hours < 2 || id1 <= id0) return DEFAULT_IDS_PER_HOUR;
  const rate = Number(id1 - id0) / hours;
  return Math.min(5_000_000, Math.max(200_000, rate));
}

/** Estimated upload time of a listing; `now` when the clock knows nothing yet. Never in the future. */
export function estimateListedAt(itemId: string, clock: IdClock | null, now: Date): Date {
  const peaks = hourlyPeaks(clock);
  if (peaks.length === 0) return now;
  let id: bigint;
  try {
    id = BigInt(itemId);
  } catch {
    return now;
  }
  const rate = idsPerHour(clock);
  const [lastT, lastId] = peaks.reduce((best, p) => (p[1] > best[1] ? p : best));
  const idNow = Number(lastId) + (rate * (now.getTime() - lastT)) / 3_600_000;
  const ageMs = Math.max(0, ((idNow - Number(id)) / rate) * 3_600_000);
  return new Date(now.getTime() - ageMs);
}

export type RingHit = { title: string; totalPrice: number; photoUrl: string | null; watchName: string };

/**
 * Does a stored listing ring the phone? Put online less than 3 hours before we saw it (not an old one pushed up), and
 * not found by the first check of its search, which stores days of history at once.
 */
export function ringsPhone(listedAt: Date | null, firstSeenAt: Date, watchCreatedAt: Date): boolean {
  if (!listedAt || firstSeenAt.getTime() - listedAt.getTime() >= 3 * 3_600_000) return false;
  return firstSeenAt.getTime() - watchCreatedAt.getTime() > 10 * 60_000;
}

export function ringTitle(list: readonly RingHit[]): string {
  const names = [...new Set(list.map((l) => l.watchName))];
  return `${list.length} nouveaux articles${names.length === 1 ? ` · ${names[0]}` : ""}`;
}

/** « Ash 5 · Ganni 7 », the cheapest price, then three titles. */
export function ringBody(list: readonly RingHit[]): string {
  const per = new Map<string, number>();
  for (const l of list) per.set(l.watchName, (per.get(l.watchName) ?? 0) + 1);
  const cheapest = Math.min(...list.map((l) => l.totalPrice));
  return [
    per.size > 1 ? [...per].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, c]) => `${n} ${c}`).join(" · ") : "",
    `À partir de ${cheapest.toFixed(2).replace(".", ",")} €`,
    ...list.slice(0, 3).map((l) => `• ${l.title}`),
  ].filter(Boolean).join("\n");
}
