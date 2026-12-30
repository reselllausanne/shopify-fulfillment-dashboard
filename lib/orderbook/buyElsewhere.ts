import { MARKET_COUNTRY, SERPAPI_KEY } from "@/market-pricing/config";
import { chfRates, currencyOfPriceText, toChf } from "@/lib/fx/chf";
import { hasReference, referencesOf, spacedReference } from "@/lib/orderbook/articleReference";

/**
 * Where else a pair can be bought, with proof. Google (through SerpAPI) only says which shops talk about an
 * article; a shop's own page says whether it sells this very barcode or this very size, in stock, right now.
 * So: gather candidate shop pages (Google Shopping on the name, Google web on the exact barcode and on the maker's
 * reference, the shops we know), then open each page and read what the shop itself publishes:
 *   - a Shopify shop: /products/<handle>.js lists every variant with its barcode, its options and its stock;
 *     a match gives a cart link (/cart/<variantId>:1) that opens the checkout with that very size;
 *   - any shop: the JSON-LD "Product" block carries gtin, availability, price and the offer's own link;
 *   - else: the barcode merely appears on the page, which is a lead and no proof.
 * Nothing is bought here; a person opens the link, checks and buys.
 */

export type Verdict = "GTIN_IN_STOCK" | "SIZE_IN_STOCK" | "UNVERIFIED";

export type BuyableOffer = {
  /** Shop name or host. */
  seller: string;
  title: string | null;
  /** The page that was read. */
  url: string;
  /** Where a person buys: a cart link that opens the checkout with the size (direct), else the offer's own page. */
  checkoutUrl: string | null;
  direct: boolean;
  verdict: Verdict;
  price: number | null;
  currency: string | null;
  /** The size as the shop writes it, when the match was made on the size. */
  sizeSeen: string | null;
  /** Short words for the screen: what was checked and how. */
  evidence: string;
  /** The shop writes the maker's reference of our article on this offer: the same article, whatever its title. */
  sameRef?: boolean;
  isSelf: boolean;
  /** The price in Swiss francs (converted at the ECB rate when the shop sells in another currency). */
  priceChf?: number | null;
  /** Whether the shop delivers to Switzerland and France, and how we know; null when nothing says. */
  delivery?: Delivery | null;
  /** Shipping to Switzerland (else France) in CHF, when the shop's page gives it. */
  shipChf?: number | null;
};

/**
 * Delivery to Switzerland / France. true: the shop says so (its page or its Shopify settings) or Google shows the
 * offer to buyers in that country; false: the shop's own list leaves the country out; null: nothing says.
 */
export type Delivery = { CH: boolean | null; FR: boolean | null; source: "page" | "shopify" | "google" };

/** Countries searched on Google Shopping when none are given: ours first, then the shops that ship to us. */
export const DEFAULT_COUNTRIES = ["ch", "fr", "de", "it", "at", "gb", "nl", "us"];

export function countriesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = String(env.BUY_ELSEWHERE_COUNTRIES ?? "").trim();
  const list = raw ? raw.split(",").map((c) => c.trim().toLowerCase()).filter((c) => /^[a-z]{2}$/.test(c)) : DEFAULT_COUNTRIES;
  return list.length ? [...new Set(list)] : [MARKET_COUNTRY.toLowerCase()];
}

/** A list of country codes read as delivery to CH / FR. */
export function deliveryFromCountries(countries: string[] | null | undefined, source: Delivery["source"]): Delivery | null {
  if (!countries?.length) return null;
  const set = new Set(countries.map((c) => c.trim().toUpperCase()));
  return { CH: set.has("CH"), FR: set.has("FR"), source };
}

/** Delivers to Switzerland or France, as far as we know. */
export function deliversChOrFr(d: Delivery | null | undefined): boolean {
  return Boolean(d && (d.CH || d.FR));
}

/** A plain Google Shopping listing: a lead, not checked. */
/** `searchLink`: the url is a search for the article, not the shop's own page of it. */
export type ShopListing = { seller: string | null; title: string | null; priceChf: number | null; url: string | null; isSelf: boolean; searchLink?: boolean };

export type BuyElsewhereInput = { gtin: string | null; name: string; sizeLabel: string | null; /** Our sku: it holds the maker's reference. */ sku?: string | null };

export type BuyElsewhereResult = {
  offers: BuyableOffer[];
  listings: ShopListing[];
  /** Google Shopping listings that did not look like the article. */
  dropped: number;
  /** Shop pages that were opened and read. */
  checked: number;
  query: string;
  size: string | null;
  notes: string[];
};

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type BuyElsewhereOptions = {
  fetch?: Fetcher;
  /** Shop hosts to ask directly (Shopify storefront search), besides BUY_ELSEWHERE_SHOPS. */
  shops?: string[];
  maxHosts?: number;
  /** Time after which the remaining shop pages are left unread (the route must answer within a minute). */
  budgetMs?: number;
  pageTimeoutMs?: number;
  serpTimeoutMs?: number;
  serpKey?: string | null;
  /** Ask Google for the sellers of its shopping products when a listing has no merchant link (one call each). */
  deep?: boolean;
  /** Google Shopping countries (gl codes). Default: ours only; countriesFromEnv() for the wide search. */
  countries?: string[];
  /** CHF per unit of each currency (tests); default the ECB rates. */
  rates?: Record<string, number>;
  log?: (line: string) => void;
};

// ───────────────────────────── Names and barcodes ─────────────────────────────

const STOP = new Set(["the", "and", "for", "with", "women", "womens", "men", "mens", "unisex", "kids", "gs", "ps", "td", "size", "taille", "new", "neuf", "eu", "us", "uk"]);

/** Words that tell one article from another: lower case, no accents, no size or gender in parentheses. */
export function articleWords(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/'s\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

/**
 * Does a shop's title look like our article? Google answers a barcode with anything, so the title must carry
 * the brand (first word) and at least half of the other words of the name.
 */
export function looksLikeArticle(name: string, title: string | null | undefined): boolean {
  const want = articleWords(name);
  if (!want.length) return true;
  const have = new Set(articleWords(title ?? ""));
  if (!have.size) return false;
  const hits = want.filter((w) => have.has(w)).length;
  return have.has(want[0]) && hits >= Math.min(want.length, Math.max(2, Math.ceil(want.length / 2)));
}

/** The article name without its parentheses (gender, size): what a shop calls it. */
export function cleanArticleName(name: string): string {
  return name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

/** Digits without leading zeros: an EAN-13, a UPC-12 and a GTIN-14 of the same article give the same key. */
export function gtinKey(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 14) return null;
  return digits.replace(/^0+/, "") || null;
}

export function sameGtin(a: unknown, b: unknown): boolean {
  const x = gtinKey(a);
  const y = gtinKey(b);
  return Boolean(x && y && x === y);
}

// ───────────────────────────── Sizes ─────────────────────────────

type Scale = "EU" | "US" | "UK" | "CM";
type Gender = "W" | "M" | "Y";
export type ParsedSize = { kind: "num"; scale: Scale | null; gender: Gender | null; value: number } | { kind: "alpha"; value: string };

const ALPHA: Record<string, string> = {
  xxxs: "xxxs",
  xxs: "xxs",
  xs: "xs",
  s: "s",
  small: "s",
  m: "m",
  medium: "m",
  l: "l",
  large: "l",
  xl: "xl",
  xxl: "xxl",
  "2xl": "xxl",
  xxxl: "xxxl",
  "3xl": "xxxl",
  os: "os",
  "one size": "os",
  onesize: "os",
  "one-size": "os",
  "taille unique": "os",
  "einheitsgrosse": "os",
  "einheitsgroesse": "os",
  tu: "os",
  u: "os",
};

const SCALES: Record<string, Scale> = { eu: "EU", eur: "EU", us: "US", uk: "UK", cm: "CM", jp: "CM" };
const GENDERS: Record<string, Gender> = { w: "W", women: "W", womens: "W", wmns: "W", wmn: "W", f: "W", femme: "W", femmes: "W", damen: "W", m: "M", men: "M", mens: "M", homme: "M", hommes: "M", herren: "M", y: "Y", youth: "Y", kids: "Y", kid: "Y", gs: "Y", c: "Y", ps: "Y", td: "Y", enfant: "Y", enfants: "Y", kinder: "Y" };

/** "40,5" → "40.5", "39 1/3" → "39.33", "42 2/3" → "42.67", "7½" → "7.5"; accents and noise words gone. */
function normalizeSizeText(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/½/g, ".5")
    .replace(/⅓/g, ".33")
    .replace(/⅔/g, ".67")
    .replace(/(\d)\s*1\/2\b/g, "$1.5")
    .replace(/(\d)\s*1\/3\b/g, "$1.33")
    .replace(/(\d)\s*2\/3\b/g, "$1.67")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/\b(?:size|sizes|taille|pointure|grosse|groesse|gr|gr\.|schuhgrosse)\b\.?/g, " ")
    .replace(/'s\b/g, "s")
    .replace(/\s+/g, " ")
    .trim();
}

/** One size written alone: "US W 8", "39 1/3", "EU 42", "25 cm", "M", "One Size", "42 - 46" (a range is a word). */
export function parseSize(raw: string | null | undefined): ParsedSize | null {
  const plain = String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const alpha = ALPHA[plain] ?? ALPHA[plain.replace(/[\s.-]/g, "")];
  if (alpha) return { kind: "alpha", value: alpha };
  const s = normalizeSizeText(plain);
  if (!s) return null;
  const range = s.match(/^(\d{1,2}(?:\.\d{1,2})?)\s*(?:-|\/)\s*(\d{1,2}(?:\.\d{1,2})?)$/);
  if (range) return { kind: "alpha", value: `${range[1]}-${range[2]}` };
  const m = s.match(/^(?:([a-z]+)\s*)?(?:([a-z]+)\s*)?(\d{1,2}(?:\.\d{1,2})?)(?:\s*([a-z]+))?(?:\s*([a-z]+))?$/);
  if (!m) return null;
  const words = [m[1], m[2], m[4], m[5]].filter((w): w is string => Boolean(w));
  let scale: Scale | null = null;
  let gender: Gender | null = null;
  for (const w of words) {
    if (SCALES[w]) scale = SCALES[w];
    else if (GENDERS[w]) gender = GENDERS[w];
    else return null; // an unknown word next to the number: not a size ("Light Oatmeal 2")
  }
  const value = Number(m[3]);
  if (!Number.isFinite(value) || value <= 0 || value > 60) return null;
  return { kind: "num", scale, gender, value };
}

/** The size written at the end of an article name: "Puma Speedcat Wedge (Women's) (38.5)" → "38.5". */
export function sizeFromName(name: string): string | null {
  const groups = [...String(name ?? "").matchAll(/\(([^()]*)\)/g)].map((m) => m[1].trim());
  for (const g of groups.reverse()) if (parseSize(g)) return g;
  return null;
}

/** The pieces of an option value a shop writes, as written: "US W 8 / EU 39 / UK 5.5" → three sizes. */
function sizeSegments(option: string): string[] {
  // A slash between two digits is a fraction ("42 2/3") or a range ("40/41"), not a separator.
  return option
    .replace(/(\d),(\d)/g, "$1.$2")
    .split(/(?<!\d)\/|\/(?!\d)|[|;()\[\]]+|\s[-–]\s|,\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Does a shop's option value name our size? Our labels are EU unless they say otherwise (StockX writes
 * "US W 8" for some women's shoes). In a shop, a bare number is EU; "US 8" is US; a women's US 8 is not a
 * men's US 8. Returns the piece of the option that matched, for the screen.
 */
export function sizeMatch(ours: string | null | undefined, option: string | null | undefined): string | null {
  const want = parseSize(ours);
  const text = String(option ?? "")
    .replace(/(\d),(\d)/g, "$1.$2")
    .trim();
  if (!want || !text) return null;
  const whole = parseSize(text);
  if (want.kind === "alpha") {
    if (whole?.kind === "alpha" && whole.value === want.value) return text.trim();
    for (const seg of sizeSegments(text)) {
      const p = parseSize(seg);
      if (p?.kind === "alpha" && p.value === want.value) return seg;
    }
    return null;
  }
  const wantScale: Scale = want.scale ?? "EU";
  const pieces = whole ? [text.trim()] : sizeSegments(text);
  for (const seg of pieces) {
    const p = parseSize(seg);
    if (!p || p.kind !== "num") continue;
    const scale: Scale = p.scale ?? "EU";
    if (scale !== wantScale) continue;
    if (Math.abs(p.value - want.value) > 0.02) continue;
    if (p.gender && want.gender && p.gender !== want.gender) continue;
    return seg;
  }
  return null;
}

// ───────────────────────────── Shopify ─────────────────────────────

export type ShopifyVariant = {
  id: number | string;
  title?: string | null;
  option1?: string | null;
  option2?: string | null;
  option3?: string | null;
  sku?: string | null;
  barcode?: string | null;
  available?: boolean | null;
  /** Cents as a number (products/<handle>.js) or a decimal string (products/<handle>.json). */
  price?: number | string | null;
};
export type ShopifyProduct = { id?: number | string; title?: string | null; handle?: string | null; vendor?: string | null; variants?: ShopifyVariant[] | null };

/** What is looked for on a page. `refs`: the maker's references of the article. */
export type Want = { gtin: string | null; name: string; size: string | null; refs?: readonly string[] };

export type ShopifyMatch = { variant: ShopifyVariant; verdict: Verdict | "SOLD_OUT"; sizeSeen: string | null; evidence: string; sameRef?: boolean };

export function shopifyPrice(v: ShopifyVariant): number | null {
  if (typeof v.price === "number") return Number.isFinite(v.price) ? v.price / 100 : null;
  if (typeof v.price === "string") {
    const n = Number.parseFloat(v.price.replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The link that opens the shop's checkout with one unit of that variant. */
export function cartUrl(origin: string, variantId: number | string): string {
  return `${origin.replace(/\/$/, "")}/cart/${String(variantId)}:1`;
}

const variantSizeTexts = (v: ShopifyVariant): string[] => [v.option1, v.option2, v.option3, v.title].filter((t): t is string => Boolean(t && t.trim()));

/**
 * The variant to buy, from a Shopify product: the one with our barcode when it is in stock; else, when the
 * product is our article, the one in stock whose option names our size.
 */
export function shopifyMatch(product: ShopifyProduct, want: Want): ShopifyMatch | null {
  const variants = product.variants ?? [];
  const byBarcode = want.gtin ? variants.filter((v) => sameGtin(v.barcode, want.gtin)) : [];
  if (byBarcode.length) {
    const live = byBarcode.find((v) => v.available === true);
    if (live) {
      const sizeSeen = want.size ? variantSizeTexts(live).map((t) => sizeMatch(want.size, t)).find(Boolean) ?? null : null;
      return { variant: live, verdict: "GTIN_IN_STOCK", sizeSeen, evidence: "variante Shopify au même code-barres, en stock" };
    }
    return { variant: byBarcode[0], verdict: "SOLD_OUT", sizeSeen: null, evidence: "variante Shopify au même code-barres, épuisée" };
  }
  if (!want.size) return null;
  const refs = want.refs ?? [];
  const productRef = hasReference(`${product.handle ?? ""} ${product.title ?? ""}`, refs);
  const alike = looksLikeArticle(want.name, product.title);
  for (const v of variants) {
    const sameRef = productRef || hasReference(v.sku, refs);
    if (v.available !== true || !(sameRef || alike)) continue;
    const seen = variantSizeTexts(v).map((t) => sizeMatch(want.size, t)).find(Boolean);
    if (seen) return { variant: v, verdict: "SIZE_IN_STOCK", sizeSeen: seen, evidence: `variante Shopify « ${seen} » en stock, ${sameRef ? "même référence" : "code-barres absent"}`, ...(sameRef ? { sameRef } : {}) };
  }
  return null;
}

// ───────────────────────────── JSON-LD ─────────────────────────────

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = <T,>(v: T | T[] | null | undefined): T[] => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : isObj(v) && typeof v.name === "string" ? v.name : isObj(v) && typeof v["@value"] === "string" ? (v["@value"] as string) : null);
const types = (o: Json): string[] => asArray(o["@type"] as string | string[] | undefined).map((t) => String(t).replace(/^.*[/:#]/, ""));

/** Every JSON-LD block of a page, parsed; broken ones skipped. */
export function jsonLdBlocks(html: string): unknown[] {
  const out: unknown[] = [];
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim().replace(/^<!--/, "").replace(/-->$/, "").replace(/<!\[CDATA\[|\]\]>/g, "");
    try {
      out.push(JSON.parse(raw));
    } catch {
      // Some shops leave a trailing comma or a comment in the block: not worth more.
    }
  }
  return out;
}

export type LdOffer = { title: string | null; url: string | null; price: number | null; currency: string | null; inStock: boolean; gtins: string[]; sizes: string[]; /** Its sku and mpn, as written. */ codes?: string[]; shipsTo?: string[] | null; shipRates?: Record<string, { value: number; currency: string | null }> };

/**
 * Countries an offer's structured data says it ships to (OfferShippingDetails → shippingDestination), with the
 * shipping price of each when the shop gives it.
 */
export function shippingOf(offer: Json): { countries: string[] | null; rates: Record<string, { value: number; currency: string | null }> } {
  const out: string[] = [];
  const rates: Record<string, { value: number; currency: string | null }> = {};
  for (const d of asArray(offer.shippingDetails as Json | Json[] | undefined)) {
    if (!isObj(d)) continue;
    const rate = isObj(d.shippingRate) ? d.shippingRate : null;
    const value = rate ? Number(typeof rate.value === "string" ? rate.value.replace(",", ".") : rate.value) : NaN;
    for (const dest of asArray(d.shippingDestination as Json | Json[] | undefined)) {
      if (!isObj(dest)) continue;
      for (const c of asArray(dest.addressCountry as unknown)) {
        const code = (typeof c === "string" ? c : isObj(c) ? str(c.name) ?? str(c["@id"]) : null)?.trim().toUpperCase();
        if (!code || !/^[A-Z]{2}$/.test(code)) continue;
        out.push(code);
        if (Number.isFinite(value) && value >= 0 && !(code in rates)) rates[code] = { value, currency: rate ? str(rate.currency)?.toUpperCase() ?? null : null };
      }
    }
  }
  return { countries: out.length ? [...new Set(out)] : null, rates };
}

const PRODUCT_TYPES = new Set(["Product", "ProductGroup", "ProductModel", "IndividualProduct", "SomeProducts", "Vehicle"]);
const GTIN_KEYS = ["gtin13", "gtin12", "gtin14", "gtin8", "gtin", "isbn", "sku", "mpn", "productID"];
const SIZE_KEYS = new Set(["size", "taille", "grosse", "groesse", "größe", "pointure", "shoe size", "schuhgrösse", "schuhgröße"]);

function gtinsOf(o: Json): string[] {
  const out: string[] = [];
  for (const k of GTIN_KEYS) {
    const v = o[k];
    for (const s of asArray(v as string | string[] | undefined)) {
      const key = gtinKey(s);
      if (key) out.push(key);
    }
  }
  return out;
}

const codesOf = (o: Json): string[] => [o.sku, o.mpn, o.productID].map(str).filter((s): s is string => Boolean(s));

function sizesOf(o: Json): string[] {
  const out: string[] = [];
  const s = str(o.size);
  if (s) out.push(s);
  for (const p of asArray(o.additionalProperty as Json | Json[] | undefined)) {
    if (!isObj(p)) continue;
    const name = String(p.name ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const value = str(p.value);
    if (value && SIZE_KEYS.has(name)) out.push(value);
  }
  return out;
}

function priceOf(offer: Json): { price: number | null; currency: string | null } {
  const spec = isObj(offer.priceSpecification) ? offer.priceSpecification : asArray(offer.priceSpecification as Json[] | undefined).find(isObj) ?? null;
  const raw = offer.price ?? offer.lowPrice ?? spec?.price ?? null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw.replace(/[^0-9.,]/g, "").replace(",", ".")) : NaN;
  const currency = str(offer.priceCurrency) ?? (spec ? str(spec.priceCurrency) : null);
  return { price: Number.isFinite(n) && n > 0 ? n : null, currency: currency ? currency.toUpperCase() : null };
}

/**
 * The offers a page publishes as structured data, each with the barcodes and sizes said about it (on the offer,
 * its item, or the product it belongs to). Variants of a ProductGroup are products of their own.
 */
export function jsonLdOffers(html: string): LdOffer[] {
  const out: LdOffer[] = [];
  const seen = new Set<unknown>();
  const visitProduct = (p: Json, inherited: { gtins: string[]; sizes: string[]; codes: string[]; title: string | null; url: string | null }) => {
    if (seen.has(p)) return;
    seen.add(p);
    const ctx = {
      gtins: [...inherited.gtins, ...gtinsOf(p)],
      sizes: [...inherited.sizes, ...sizesOf(p)],
      codes: [...inherited.codes, ...codesOf(p)],
      title: str(p.name) ?? inherited.title,
      url: str(p.url) ?? inherited.url,
    };
    const offers: Json[] = [];
    for (const o of asArray(p.offers as Json | Json[] | undefined)) {
      if (!isObj(o)) continue;
      const inner = asArray(o.offers as Json | Json[] | undefined).filter(isObj);
      if (types(o).includes("AggregateOffer") && inner.length) offers.push(...inner);
      else offers.push(o);
    }
    for (const o of offers) {
      const item = isObj(o.itemOffered) ? o.itemOffered : null;
      const availability = String(o.availability ?? "");
      const { price, currency } = priceOf(o);
      out.push({
        title: (item ? str(item.name) : null) ?? ctx.title,
        url: str(o.url) ?? (item ? str(item.url) : null) ?? ctx.url,
        price,
        currency,
        inStock: /InStock|InStoreOnly|OnlineOnly/i.test(availability),
        gtins: [...new Set([...ctx.gtins, ...gtinsOf(o), ...(item ? gtinsOf(item) : [])])],
        sizes: [...new Set([...ctx.sizes, ...(item ? sizesOf(item) : []), ...(ctx.title ? [ctx.title] : [])])],
        codes: [...new Set([...ctx.codes, ...codesOf(o), ...(item ? codesOf(item) : [])])],
        ...((sh) => ({ shipsTo: sh.countries, shipRates: sh.rates }))(shippingOf(o)),
      });
    }
    for (const v of asArray(p.hasVariant as Json | Json[] | undefined)) if (isObj(v)) visitProduct(v, { ...ctx, title: ctx.title });
    for (const v of asArray(p.model as Json | Json[] | undefined)) if (isObj(v)) visitProduct(v, ctx);
  };
  const walk = (node: unknown, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, depth + 1);
      return;
    }
    if (!isObj(node)) return;
    if (types(node).some((t) => PRODUCT_TYPES.has(t))) visitProduct(node, { gtins: [], sizes: [], codes: [], title: null, url: null });
    for (const [k, v] of Object.entries(node)) if (k !== "offers" && k !== "hasVariant" && (Array.isArray(v) || isObj(v))) walk(v, depth + 1);
  };
  for (const b of jsonLdBlocks(html)) walk(b, 0);
  return out;
}

export type LdMatch = { offer: LdOffer; verdict: Verdict | "SOLD_OUT"; sizeSeen: string | null; evidence: string; sameRef?: boolean };

/** The structured offer to buy: same barcode in stock first; else our article in our size, in stock. */
export function jsonLdMatch(offers: LdOffer[], want: Want): LdMatch | null {
  const key = gtinKey(want.gtin);
  if (key) {
    const same = offers.filter((o) => o.gtins.includes(key));
    const live = same.find((o) => o.inStock);
    if (live) return { offer: live, verdict: "GTIN_IN_STOCK", sizeSeen: want.size ? live.sizes.map((s) => sizeMatch(want.size, s)).find(Boolean) ?? null : null, evidence: "fiche produit de la boutique au même code-barres, en stock" };
    if (same.length) return { offer: same[0], verdict: "SOLD_OUT", sizeSeen: null, evidence: "fiche produit au même code-barres, épuisée" };
  }
  if (!want.size) return null;
  for (const o of offers) {
    const sameRef = hasReference([o.title, o.url, ...(o.codes ?? [])].filter(Boolean).join(" | "), want.refs ?? []);
    if (!o.inStock || !(sameRef || looksLikeArticle(want.name, o.title))) continue;
    const seen = o.sizes.map((s) => sizeMatch(want.size, s)).find(Boolean);
    if (seen) return { offer: o, verdict: "SIZE_IN_STOCK", sizeSeen: seen, evidence: `fiche produit de la boutique, taille « ${seen} » en stock, ${sameRef ? "même référence" : "code-barres absent"}`, ...(sameRef ? { sameRef } : {}) };
  }
  return null;
}

// ───────────────────────────── Hosts and links ─────────────────────────────

const NOISE = /(^|\.)(google\.[a-z.]+|gstatic\.com|googleusercontent\.com|stockx\.com|ebay\.[a-z.]+|amazon\.[a-z.]+|aliexpress\.[a-z.]+|alibaba\.com|wish\.com|temu\.com|vinted\.[a-z]+|ricardo\.ch|tutti\.ch|anibis\.ch|facebook\.com|instagram\.com|pinterest\.[a-z.]+|youtube\.com|tiktok\.com|reddit\.com|wikipedia\.org|twitter\.com|x\.com|klarna\.com|idealo\.[a-z]+|toppreise\.ch|geizhals\.[a-z]+|pricerunner\.[a-z]+|shopping\.com|gs1\.[a-z]+|upcitemdb\.com|barcodelookup\.com|ean-search\.org|go-upc\.com|barcodespider\.com|ean-db\.com|eandata\.com|kickscrew\.com|goat\.com|klekt\.com|grailed\.com|danawa\.com|gmarket\.co\.kr|shinsegaetvshopping\.com|buyma\.com|kream\.co\.kr|lazada\.[a-z.]+|joom\.[a-z]+|heureka\.[a-z]+|allegro\.[a-z]+|shein\.com|judge\.me|sneakerjagers\.com|sneakers123\.com|vipavenue\.ru)$/i;
const SELF = /resell[-\s]?lausanne/i;
/** Shops never proposed (Théo 2026-12-12: same pairs as ours, nothing to buy there). */
const BLOCKED = /hyped[-\s]?stuff/i;

/** One name per shop: "StockX", "stockx.com" and "StockX - Europe" are the same line. */
export function sellerKey(seller: string | null | undefined): string {
  const s = String(seller ?? "").trim().toLowerCase();
  if (s.includes("stockx")) return "stockx";
  return s.split(/\s[-–|]\s/)[0].replace(/^www\./, "").replace(/\.(ch|com|de|fr|eu|net)$/, "").replace(/[^a-z0-9]+/g, "");
}

/** Where to look when Google gives no link to the shop: the shop's own search, else a web search that shows no consent wall. */
export function searchLinkFor(seller: string | null, name: string): string {
  const q = encodeURIComponent(name);
  const s = String(seller ?? "").trim().toLowerCase();
  if (sellerKey(s) === "stockx") return `https://stockx.com/search?s=${q}`;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return `https://${s}/search?q=${q}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent([seller, name].filter(Boolean).join(" "))}`;
}

export function hostOf(url: string | null | undefined): string | null {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

export function isNoiseHost(host: string | null): boolean {
  return !host || NOISE.test(host);
}

/** A Google redirect (google.com/url?q=…) unwrapped to the merchant's link; other links unchanged. */
export function unwrapGoogleLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (/(^|\.)google\.[a-z.]+$/i.test(u.hostname)) {
      const inner = u.searchParams.get("q") ?? u.searchParams.get("url") ?? u.searchParams.get("adurl");
      if (inner && /^https?:\/\//i.test(inner)) return inner;
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * A link a person can follow to a shop: a Google redirect is unwrapped, a Google page itself (shopping product
 * page, search) is dropped, because it lands on Google's consent wall and names no shop.
 */
export function merchantLink(url: string | null | undefined): string | null {
  const u = unwrapGoogleLink(url);
  const host = hostOf(u);
  return u && host && !/(^|\.)google\.[a-z.]+$/i.test(host) ? u : null;
}

/** The product handle of a Shopify-looking URL: /products/<handle>. */
export function shopifyHandle(url: string): string | null {
  try {
    const m = new URL(url).pathname.match(/\/products\/([a-z0-9][a-z0-9._%-]*)/i);
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * What may be shown to a person (Théo 2026-12-14): the same barcode only, never a look-alike. An article without
 * a barcode has no such proof: then the size in stock counts, on an offer that carries the maker's reference of
 * the article or a title with every word of the name. Our own shop is no place to buy: never in the list
 * (LEGO 43222, 2026-12-30: "Achetable maintenant (1)" was us).
 */
export function exactOffers(all: BuyableOffer[], want: { gtin: string | null; name: string }): BuyableOffer[] {
  const offers = all.filter((o) => !o.isSelf);
  if (gtinKey(want.gtin)) return offers.filter((o) => o.verdict !== "SIZE_IN_STOCK");
  const words = articleWords(want.name);
  return offers.filter((o) => {
    if (o.sameRef) return true;
    const have = new Set(articleWords(o.title ?? ""));
    return words.length > 0 && words.every((w) => have.has(w));
  });
}

/** The order in which a person wants to read the offers: sure first, cheap first; our own shop last (it is no purchase). */
export function rankOffers(offers: BuyableOffer[]): BuyableOffer[] {
  const rank: Record<Verdict, number> = { GTIN_IN_STOCK: 0, SIZE_IN_STOCK: 1, UNVERIFIED: 2 };
  return [...offers].sort((a, b) => Number(a.isSelf) - Number(b.isSelf) || rank[a.verdict] - rank[b.verdict] || (a.price ?? Infinity) - (b.price ?? Infinity) || a.seller.localeCompare(b.seller));
}

// ───────────────────────────── Network ─────────────────────────────

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const MAX_HTML = 1_500_000;

type Page = { status: number; text: string; url: string; contentType: string };

async function fetchPage(f: Fetcher, url: string, timeoutMs: number, accept = "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5"): Promise<Page | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await f(url, { signal: controller.signal, redirect: "follow", headers: { "user-agent": UA, accept, "accept-language": "fr-CH,fr;q=0.9,de-CH;q=0.8,de;q=0.7,en;q=0.6" } });
    const text = (await res.text()).slice(0, MAX_HTML);
    return { status: res.status, text, url: res.url || url, contentType: res.headers.get("content-type") ?? "" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonAt<T>(f: Fetcher, url: string, timeoutMs: number): Promise<T | null> {
  const p = await fetchPage(f, url, timeoutMs, "application/json,text/javascript;q=0.9,*/*;q=0.5");
  if (!p || p.status >= 400) return null;
  try {
    return JSON.parse(p.text) as T;
  } catch {
    return null;
  }
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// SerpAPI shapes (only what is read). A shopping result carries no merchant link any more: the "immersive
// product" page behind its token lists the stores with their own links.
type SerpShopping = { title?: string; source?: string; link?: string; product_link?: string; product_id?: string; immersive_product_page_token?: string; extracted_price?: number; price?: string; second_hand_condition?: string };
type SerpShoppingResponse = { shopping_results?: SerpShopping[]; error?: string };
type SerpWebResponse = { organic_results?: Array<{ link?: string; title?: string; source?: string }>; error?: string };
type SerpImmersiveResponse = { product_results?: { title?: string; stores?: Array<{ name?: string; link?: string; title?: string; price?: string; extracted_price?: number }> }; error?: string };
type ShopifySuggest = { resources?: { results?: { products?: Array<{ title?: string; handle?: string; url?: string; available?: boolean }> } } };

const parseChf = (raw: string | undefined): number | null => {
  if (!raw) return null;
  const m = raw.replace(/'/g, "").match(/([0-9]+(?:[.,][0-9]{1,2})?)/);
  const n = m ? Number.parseFloat(m[1].replace(",", ".")) : NaN;
  return Number.isFinite(n) ? n : null;
};

function envShops(): string[] {
  return String(process.env.BUY_ELSEWHERE_SHOPS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
    .filter(Boolean);
}

type Candidate = { url: string; seller: string | null; title: string | null };

/**
 * One shop page, read: what it sells of our article. Shopify first (its variants are the truth), then the
 * page's structured data, then the barcode merely seen on the page.
 */
type ShopMeta = { ships_to_countries?: string[] };

async function verifyPage(f: Fetcher, c: Candidate, want: Want, timeoutMs: number, log?: (l: string) => void, rates: Record<string, number> = {}): Promise<{ offer: BuyableOffer | null; fetched: boolean }> {
  const host = hostOf(c.url);
  if (!host) return { offer: null, fetched: false };
  const page = await fetchPage(f, c.url, timeoutMs);
  if (!page || page.status >= 400 || !page.text) {
    log?.(`${host}: page unreadable (${page?.status ?? "no answer"})`);
    // A shop closed to robots (YOOX, adidas.ch) that Google knows by our reference: a person opens it. Never a proof.
    if (page && [401, 403, 429].includes(page.status) && hasReference(`${c.url} ${c.title ?? ""}`, want.refs ?? [])) {
      return { fetched: false, offer: { seller: c.seller ?? host, title: c.title, url: c.url, checkoutUrl: null, direct: false, verdict: "UNVERIFIED", price: null, currency: null, sizeSeen: null, evidence: "même référence, page fermée aux robots : taille et stock à vérifier", sameRef: true, isSelf: SELF.test(host) } };
    }
    return { offer: null, fetched: false };
  }
  const origin = new URL(page.url).origin;
  const html = page.text;
  const isSelf = SELF.test(host) || SELF.test(html.slice(0, 20_000));
  const currencyFromHtml = html.match(/Shopify\.currency\s*=\s*\{\s*"active"\s*:\s*"([A-Z]{3})"/)?.[1] ?? html.match(/"currency"\s*:\s*"([A-Z]{3})"/)?.[1] ?? null;
  const shopify = /cdn\.shopify\.com|Shopify\.theme|shopify-section|myshopify\.com/i.test(html);
  const handle = shopifyHandle(page.url) ?? shopifyHandle(c.url);

  // Shopify: the variants of the product page, else the products the storefront search finds for the barcode.
  if (shopify || handle) {
    const handles: string[] = handle ? [handle] : [];
    if (!handle && want.gtin) {
      const s = await fetchJsonAt<ShopifySuggest>(f, `${origin}/search/suggest.json?q=${encodeURIComponent(want.gtin)}&resources[type]=product&resources[limit]=3`, timeoutMs);
      for (const p of s?.resources?.results?.products ?? []) if (p.handle) handles.push(p.handle);
    }
    for (const h of handles.slice(0, 2)) {
      const product = await fetchJsonAt<ShopifyProduct>(f, `${origin}/products/${encodeURIComponent(h)}.js`, timeoutMs);
      if (!product?.variants?.length) continue;
      const m = shopifyMatch(product, want);
      if (!m) continue;
      if (m.verdict === "SOLD_OUT") {
        log?.(`${host}: ${m.evidence}`);
        return { offer: null, fetched: true };
      }
      // Every Shopify shop publishes the countries it ships to.
      const meta = await fetchJsonAt<ShopMeta>(f, `${origin}/meta.json`, timeoutMs);
      return {
        fetched: true,
        offer: {
          delivery: deliveryFromCountries(meta?.ships_to_countries, "shopify"),
          seller: c.seller ?? host,
          title: product.title ?? c.title,
          url: `${origin}/products/${h}`,
          checkoutUrl: cartUrl(origin, m.variant.id),
          direct: true,
          verdict: m.verdict,
          price: shopifyPrice(m.variant),
          currency: currencyFromHtml,
          sizeSeen: m.sizeSeen,
          evidence: m.evidence,
          ...(m.sameRef ? { sameRef: true } : {}),
          isSelf,
        },
      };
    }
  }

  // Any shop: the structured data of the page.
  const ld = jsonLdMatch(jsonLdOffers(html), want);
  if (ld) {
    if (ld.verdict === "SOLD_OUT") {
      log?.(`${host}: ${ld.evidence}`);
      return { offer: null, fetched: true };
    }
    const url = ld.offer.url && /^https?:\/\//i.test(ld.offer.url) ? ld.offer.url : ld.offer.url?.startsWith("/") ? `${origin}${ld.offer.url}` : page.url;
    const shipRate = ld.offer.shipRates?.CH ?? ld.offer.shipRates?.FR ?? null;
    return {
      fetched: true,
      offer: {
        delivery: deliveryFromCountries(ld.offer.shipsTo, "page"),
        shipChf: shipRate ? toChf(shipRate.value, shipRate.currency ?? ld.offer.currency ?? currencyFromHtml, rates) : null,
        seller: c.seller ?? host, title: ld.offer.title ?? c.title, url: page.url, checkoutUrl: url, direct: false, verdict: ld.verdict, price: ld.offer.price, currency: ld.offer.currency ?? currencyFromHtml, sizeSeen: ld.sizeSeen, evidence: ld.evidence, ...(ld.sameRef ? { sameRef: true } : {}), isSelf },
    };
  }

  // The barcode seen on the page: a lead for a person, nothing more.
  const key = gtinKey(want.gtin);
  if (key && (html.includes(key) || html.includes(`0${key}`))) {
    return {
      fetched: true,
      offer: { seller: c.seller ?? host, title: c.title, url: page.url, checkoutUrl: page.url, direct: false, verdict: "UNVERIFIED", price: null, currency: null, sizeSeen: null, evidence: "code-barres vu sur la page, stock et taille non vérifiés", isSelf },
    };
  }
  log?.(`${host}: nothing of ours on the page`);
  return { offer: null, fetched: true };
}

/**
 * Pure: what Google is asked about a reference, three searches at most: the reference as shops write it, exactly;
 * the brand with it, unquoted (it brings the shops that split it over the page); glued, when it differs.
 */
export function referenceQueries(name: string, refs: readonly string[]): string[] {
  if (!refs.length) return [];
  const [first] = refs;
  const spaced = spacedReference(first);
  const brand = name.split(" ").slice(0, 2).join(" ");
  return [...new Set([refs.slice(0, 3).map((r) => `"${spacedReference(r)}"`).join(" OR "), `${brand} ${spaced}`, ...(first !== spaced ? [`"${first}"`] : [])])];
}

/**
 * The whole search: candidates from Google Shopping (name), Google web (exact barcode) and the shops we know;
 * each shop page read; sure offers first. Budget: SerpAPI calls in parallel, pages in parallel, four at a time.
 */
export async function findBuyableOffers(input: BuyElsewhereInput, opts: BuyElsewhereOptions = {}): Promise<BuyElsewhereResult> {
  const f: Fetcher = opts.fetch ?? ((u, i) => fetch(u, i));
  const key = opts.serpKey === undefined ? SERPAPI_KEY ?? null : opts.serpKey;
  const serpTimeout = opts.serpTimeoutMs ?? 10_000;
  const pageTimeout = opts.pageTimeoutMs ?? 8_000;
  const deadline = Date.now() + (opts.budgetMs ?? 32_000);
  const log = opts.log;
  const notes: string[] = [];
  const name = cleanArticleName(input.name);
  const size = input.sizeLabel?.trim() || sizeFromName(input.name);
  const gtinDigits = gtinKey(input.gtin) ? String(input.gtin).replace(/\D/g, "") : null;
  const refs = referencesOf(input.sku, size);
  const want: Want = { gtin: gtinDigits, name, size, refs };
  const maxHosts = opts.maxHosts ?? ((opts.countries?.length ?? 1) > 1 ? 20 : 10) + (refs.length ? 10 : 0);
  const home = MARKET_COUNTRY.toLowerCase();
  const countries = [...new Set((opts.countries?.length ? opts.countries : [home]).map((c) => c.toLowerCase()))];
  const ratesP = opts.rates ? Promise.resolve(opts.rates) : chfRates(f as typeof fetch);
  const serpIn = (gl: string, params: Record<string, string>) => `https://serpapi.com/search.json?${new URLSearchParams({ ...params, gl, hl: "fr", api_key: key ?? "" }).toString()}`;
  const serp = (params: Record<string, string>) => serpIn(home, params);

  // Google Shopping in every country asked: a shop shown to buyers of a country says it delivers there.
  const shoppingP: Promise<Array<{ gl: string; res: SerpShoppingResponse | null }>> = key && name
    ? Promise.all(countries.map(async (gl) => ({ gl, res: await fetchJsonAt<SerpShoppingResponse>(f, serpIn(gl, { engine: "google_shopping", q: name, ...(gl === home ? { currency: "CHF" } : {}) }), serpTimeout) })))
    : Promise.resolve([]);
  const webP: Promise<SerpWebResponse | null> = key && gtinDigits ? fetchJsonAt<SerpWebResponse>(f, serp({ engine: "google", q: `"${gtinDigits}"`, num: "10" }), serpTimeout) : Promise.resolve(null);
  const refP: Promise<Array<SerpWebResponse | null>> = Promise.all(key ? referenceQueries(name, refs).map((q) => fetchJsonAt<SerpWebResponse>(f, serp({ engine: "google", q, num: "20" }), serpTimeout)) : []);
  const shops = [...new Set([...(opts.shops ?? []), ...envShops()])];
  const suggestP = Promise.all(
    gtinDigits
      ? shops.map(async (host) => {
          const s = await fetchJsonAt<ShopifySuggest>(f, `https://${host}/search/suggest.json?q=${encodeURIComponent(gtinDigits)}&resources[type]=product&resources[limit]=3`, pageTimeout);
          return (s?.resources?.results?.products ?? []).filter((p) => p.handle).map((p): Candidate => ({ url: `https://${host}/products/${p.handle}`, seller: host, title: p.title ?? null }));
        })
      : []
  );
  const [shoppingByCountry, web, byRef, suggested, rates] = await Promise.all([shoppingP, webP, refP, suggestP, ratesP]);
  const shopping = shoppingByCountry.find((s) => s.gl === home)?.res ?? shoppingByCountry[0]?.res ?? null;
  if (!key) notes.push("Clé SerpAPI absente : seules les boutiques connues ont été interrogées.");
  // "No results" is an ordinary answer for a barcode nobody wrote on a page; other errors are worth a word.
  const noResults = /hasn't returned any results/i;
  if (shopping?.error && !noResults.test(shopping.error)) notes.push(`Google Shopping n'a pas répondu (${shopping.error}).`);
  if (web?.error && !noResults.test(web.error)) notes.push(`La recherche Google sur le code-barres n'a pas répondu (${web.error}).`);

  // Google Shopping listings of every country: leads, kept when they look like the article.
  type Row = SerpShopping & { gl: string };
  const rows: Row[] = shoppingByCountry
    .flatMap(({ gl, res }) => (res?.shopping_results ?? []).map((r) => ({ ...r, gl })))
    .filter((r) => !r.second_hand_condition && !BLOCKED.test(`${r.source ?? ""} ${r.link ?? ""}`));
  const kept = rows.filter((r) => looksLikeArticle(name, r.title));
  const dropped = rows.length - kept.length;
  /** Shops (name and host) Google shows to the buyers of each country. */
  const shownIn = new Map<string, Set<string>>();
  for (const r of kept) {
    const set = shownIn.get(r.gl) ?? new Set<string>();
    if (r.source) set.add(sellerKey(r.source));
    const h = hostOf(merchantLink(r.link));
    if (h) set.add(h.replace(/^www\./, ""));
    shownIn.set(r.gl, set);
  }
  const shown = (gl: string, seller: string | null, url: string | null) => {
    const set = shownIn.get(gl);
    if (!set) return false;
    const h = hostOf(url)?.replace(/^www\./, "");
    return Boolean((seller && set.has(sellerKey(seller))) || (h && set.has(h)));
  };
  const localPrice = (r: SerpShopping) => (typeof r.extracted_price === "number" ? r.extracted_price : parseChf(r.price));
  const currencyOf = (r: Row) => currencyOfPriceText(r.price) ?? (r.gl === home ? "CHF" : null);
  const priceOf = (r: Row) => toChf(localPrice(r), currencyOf(r), rates);
  // One line per shop: its cheapest listing (StockX alone would fill the list, one line per country).
  const perShop = new Map<string, Row>();
  for (const r of [...kept].sort((a, b) => (priceOf(a) ?? Infinity) - (priceOf(b) ?? Infinity))) {
    if (!((priceOf(r) ?? 0) > 0)) continue;
    const shop = sellerKey(r.source) || `${r.title}`;
    if (!perShop.has(shop)) perShop.set(shop, r);
  }
  const cheapest = [...perShop.values()];
  /** The shop's own link of a listing, learnt from Google's product page. */
  const storeLinks = new Map<Row, string>();

  // Candidate shop pages, one per host.
  const candidates: Candidate[] = [];
  const hosts = new Set<string>();
  const add = (url: string | null | undefined, seller: string | null, title: string | null) => {
    const direct = unwrapGoogleLink(url);
    const host = hostOf(direct);
    if (!direct || !host || isNoiseHost(host) || BLOCKED.test(host) || hosts.has(host)) return;
    hosts.add(host);
    candidates.push({ url: direct, seller, title });
  };
  for (const c of suggested.flat()) add(c.url, c.seller, c.title);
  // First: a page Google knows by the reference is our article, where a name only looks like it.
  for (const r of byRef.flatMap((res) => res?.organic_results ?? [])) add(r.link, r.source ?? null, r.title ?? null);
  for (const r of kept) add(r.link, r.source ?? null, r.title ?? null);
  // Google's stores behind the cheapest listings that look like the article (one call each, in parallel).
  if (key && opts.deep !== false) {
    const withToken = cheapest.filter((r) => r.immersive_product_page_token && sellerKey(r.source) !== "stockx" && !(r.source && SELF.test(r.source)) && !merchantLink(r.link)).slice(0, 8);
    const pages = await Promise.all(withToken.map((r) => fetchJsonAt<SerpImmersiveResponse>(f, serp({ engine: "google_immersive_product", page_token: String(r.immersive_product_page_token) }), serpTimeout)));
    pages.forEach((p, i) => {
      for (const s of p?.product_results?.stores ?? []) {
        if (BLOCKED.test(`${s.name ?? ""} ${s.link ?? ""}`)) continue;
        const link = merchantLink(s.link);
        if (link && sellerKey(s.name) === sellerKey(withToken[i].source)) storeLinks.set(withToken[i], link);
        add(s.link, s.name ?? null, s.title ?? withToken[i].title ?? null);
      }
    });
  }
  // A listing whose source is written as a host ("galaxus.ch"): the shop itself, searched for the barcode.
  for (const r of kept) if (r.source && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(r.source.trim())) add(`https://${r.source.trim().toLowerCase()}/`, r.source, r.title ?? null);
  for (const r of web?.organic_results ?? []) add(r.link, r.source ?? null, r.title ?? null);
  const toCheck = candidates.slice(0, maxHosts);
  log?.(`candidates: ${toCheck.map((c) => hostOf(c.url)).join(", ") || "none"}`);

  let skipped = 0;
  const results = await pool(toCheck, 5, async (c) => {
    if (Date.now() > deadline) {
      skipped += 1;
      return { offer: null, fetched: false };
    }
    return verifyPage(f, c, want, pageTimeout, log, rates);
  });
  if (skipped) notes.push(`${skipped} boutique(s) non lue(s), temps écoulé.`);
  const offers = rankOffers(
    results
      .map((r) => r.offer)
      .filter((o): o is BuyableOffer => Boolean(o))
      .map((o) => {
        const currency = o.currency ?? (/\.ch$/i.test(hostOf(o.url) ?? "") ? "CHF" : null);
        // No word from the shop itself: Google showing it to Swiss or French buyers is the proof left.
        const google: Delivery | null = shownIn.size && (shown("ch", o.seller, o.url) || shown("fr", o.seller, o.url)) ? { CH: shown("ch", o.seller, o.url) || null, FR: shown("fr", o.seller, o.url) || null, source: "google" } : null;
        return { ...o, priceChf: toChf(o.price, currency, rates), delivery: o.delivery ?? google };
      })
  );
  const checked = results.filter((r) => r.fetched).length;
  if (hosts.has("galaxus.ch") || hosts.has("digitec.ch")) notes.push("Galaxus liste aussi nos propres offres : vérifier le vendeur sur la page.");
  const listings: ShopListing[] = cheapest.map((r): ShopListing => {
    const seller = r.source ?? null;
    // Never a Google page as a link: Théo followed one and landed on Google's consent wall.
    const direct = merchantLink(r.link) ?? merchantLink(r.product_link) ?? storeLinks.get(r) ?? null;
    return { seller, title: r.title ?? null, priceChf: priceOf(r), url: direct ?? searchLinkFor(seller, name || String(r.title ?? "")), isSelf: Boolean(seller && SELF.test(seller)), ...(direct ? {} : { searchLink: true }) };
  });
  return { offers, listings, dropped, checked, query: name || gtinDigits || "", size, notes };
}
