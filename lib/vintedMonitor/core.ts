/**
 * Vinted monitor — pure rules (no database, no network): reading a Vinted search row, the filters of a watch,
 * the profit estimate, the links, and what a pasted URL means. Tested in core.test.ts.
 */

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

export type WatchRules = {
  query: string;
  strictWords: boolean;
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

/** Why a listing is refused by the watch, or null when it passes. */
export function refusal(listing: VintedListing, rules: WatchRules): string | null {
  const hay = ` ${words(`${listing.title} ${listing.brand ?? ""}`).join(" ")} `;
  if (rules.strictWords) {
    for (const w of words(rules.query)) {
      if (!hay.includes(` ${w} `) && !hay.includes(` ${w}s `)) return `mot absent: ${w}`;
    }
  }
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

/** Seconds between two polls of one watch so that all active watches stay within the daily call budget. */
export function pollIntervalSec(activeWatches: number, maxPollsPerDay: number, minSec = 120): number {
  if (activeWatches <= 0) return minSec;
  const budget = Math.max(1, maxPollsPerDay);
  return Math.max(minSec, Math.ceil((86_400 * activeWatches) / budget));
}

export function zurichDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
