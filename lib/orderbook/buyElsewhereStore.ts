import { hostOf, type BuyableOffer, type BuyElsewhereResult, type Delivery, type ShopListing, type Verdict } from "./buyElsewhere";
import { decimalToNumber, normalizeCurrency, normalizeGtin, normalizePrice, normalizeSize, normalizeText, normalizeUrl, type JsonValue, type ObservationRow } from "@/lib/priceObservations/normalize";
import { isMissingTableError, recordPriceObservations, type PriceDb } from "@/lib/priceObservations/store";

/**
 * "Où acheter" remembers what it saw. Every offer and every Google Shopping listing of a search becomes a price
 * observation (kept for the price history), and a search asked again within the hour is answered from those rows
 * instead of paying SerpApi again — also after a deploy, which empties the in-memory cache. Best effort both
 * ways: a database that is slow, down or without the table never fails nor delays the search much.
 */

/** One search an hour per article and size (the cache of the route, and the freshness of the stored answer). */
export const WHERE_TO_BUY_TTL_MS = 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const MAX_OFFERS = 50;
const MAX_LISTINGS = 60;

/** Seen at most `ttlMs` ago (a row slightly in the future, another server's clock, still counts). */
export function isFresh(atMs: number, nowMs: number, ttlMs = WHERE_TO_BUY_TTL_MS): boolean {
  return Number.isFinite(atMs) && nowMs - atMs <= ttlMs && atMs - nowMs <= CLOCK_SKEW_MS;
}

const squash = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/**
 * The question asked. With a barcode: the barcode and the size, whatever the channel calls the article (the
 * shops are checked on the barcode). Without: the name and the size.
 */
export function whereToBuyKey(input: { gtin: string | null; name: string; size: string | null }): string {
  const gtin = normalizeGtin(input.gtin);
  return gtin ? `g:${gtin}|${squash(input.size)}` : `n:${squash(input.name)}|${squash(input.size)}`;
}

/** What is kept next to each row of a search, to answer the same question again without searching. */
type WtbDetails = {
  wtb: 1;
  search: string;
  run: string;
  list: "offer" | "listing";
  rank: number;
  query: string;
  searchSize: string | null;
  dropped: number;
  checked: number;
  notes: string[];
  isSelf: boolean;
  searchLink?: boolean;
  verdict?: Verdict;
  checkoutUrl?: string | null;
  direct?: boolean;
  evidence?: string;
  sameRef?: boolean;
  sizeSeen?: string | null;
  priceChf?: number | null;
  shipChf?: number | null;
  delivery?: Delivery | null;
};

export type SearchSummary = Pick<BuyElsewhereResult, "offers" | "listings" | "dropped" | "checked" | "query" | "size" | "notes">;

export type SearchRecord = {
  key: string;
  /** One id per search: two searches of the same article in the same hour never mix. */
  run: string;
  at: Date;
  input: { gtin: string | null; sku: string | null; name: string; size: string | null };
  result: SearchSummary;
  observedBy: string;
};

/** The rows of one search: the checked shop offers (shop_page), then the Google Shopping listings. */
export function observationsFromSearch(rec: SearchRecord): ObservationRow[] {
  const gtin = normalizeGtin(rec.input.gtin);
  const sku = normalizeText(rec.input.sku, 64);
  const size = normalizeSize(rec.result.size ?? rec.input.size);
  const common = {
    wtb: 1 as const,
    search: rec.key,
    run: rec.run,
    query: rec.result.query,
    searchSize: rec.result.size,
    dropped: rec.result.dropped,
    checked: rec.result.checked,
    notes: rec.result.notes.slice(0, 10),
  };
  const offers = rec.result.offers.slice(0, MAX_OFFERS).map((o, rank): ObservationRow => {
    const details: WtbDetails = { ...common, list: "offer", rank, isSelf: o.isSelf, verdict: o.verdict, checkoutUrl: o.checkoutUrl, direct: o.direct, evidence: o.evidence, ...(o.sameRef ? { sameRef: true } : {}), sizeSeen: o.sizeSeen, priceChf: o.priceChf ?? null, shipChf: o.shipChf ?? null, delivery: o.delivery ?? null };
    return {
      gtin,
      sku,
      // The shop was matched on our barcode or our size: the sighting is for the size asked.
      size,
      title: normalizeText(o.title, 200),
      sourceKind: "shop_page",
      sourceName: normalizeText(o.seller, 120) ?? hostOf(o.url) ?? "Boutique",
      url: normalizeUrl(o.url),
      price: normalizePrice(o.price),
      currency: normalizeCurrency(o.currency),
      inStock: o.verdict === "UNVERIFIED" ? null : true,
      observedAt: rec.at,
      observedBy: rec.observedBy,
      notes: normalizeText(o.evidence, 500),
      details: details as unknown as JsonValue,
    };
  });
  const listings = rec.result.listings.slice(0, MAX_LISTINGS).map((l, rank): ObservationRow => {
    const details: WtbDetails = { ...common, list: "listing", rank, isSelf: l.isSelf, ...(l.searchLink ? { searchLink: true } : {}) };
    return {
      gtin,
      sku,
      // A Google Shopping listing is found on the article name: its size is not known.
      size: null,
      title: normalizeText(l.title, 200),
      sourceKind: "google_shopping",
      sourceName: normalizeText(l.seller, 120) ?? hostOf(l.url) ?? "Google Shopping",
      url: normalizeUrl(l.url),
      price: normalizePrice(l.priceChf),
      currency: "CHF",
      inStock: null,
      observedAt: rec.at,
      observedBy: rec.observedBy,
      notes: null,
      details: details as unknown as JsonValue,
    };
  });
  return [...offers, ...listings];
}

/** A stored row as read back (price is a Prisma Decimal there). */
export type StoredRow = {
  sourceKind: string;
  sourceName: string;
  title: string | null;
  url: string | null;
  price: unknown;
  currency: string | null;
  notes: string | null;
  observedAt: Date;
  details: unknown;
};

export type StoredSearch = SearchSummary & { at: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const VERDICTS: Verdict[] = ["GTIN_IN_STOCK", "SIZE_IN_STOCK", "UNVERIFIED"];

function readDetails(v: unknown): WtbDetails | null {
  if (!isObj(v) || v.wtb !== 1 || typeof v.search !== "string" || typeof v.run !== "string") return null;
  if (v.list !== "offer" && v.list !== "listing") return null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const strOrNull = (x: unknown) => (typeof x === "string" ? x : null);
  return {
    wtb: 1,
    search: v.search,
    run: v.run,
    list: v.list,
    rank: num(v.rank),
    query: typeof v.query === "string" ? v.query : "",
    searchSize: strOrNull(v.searchSize),
    dropped: num(v.dropped),
    checked: num(v.checked),
    notes: Array.isArray(v.notes) ? v.notes.filter((n): n is string => typeof n === "string") : [],
    isSelf: v.isSelf === true,
    searchLink: v.searchLink === true,
    verdict: VERDICTS.includes(v.verdict as Verdict) ? (v.verdict as Verdict) : "UNVERIFIED",
    checkoutUrl: strOrNull(v.checkoutUrl),
    direct: v.direct === true,
    evidence: typeof v.evidence === "string" ? v.evidence : "",
    sameRef: v.sameRef === true,
    sizeSeen: strOrNull(v.sizeSeen),
    priceChf: typeof v.priceChf === "number" && Number.isFinite(v.priceChf) ? v.priceChf : null,
    shipChf: typeof v.shipChf === "number" && Number.isFinite(v.shipChf) ? v.shipChf : null,
    delivery: readDelivery(v.delivery),
  };
}

function readDelivery(v: unknown): Delivery | null {
  if (!isObj(v) || !["page", "shopify", "google"].includes(String(v.source))) return null;
  const b = (x: unknown) => (x === true ? true : x === false ? false : null);
  return { CH: b(v.CH), FR: b(v.FR), source: v.source as Delivery["source"] };
}

/**
 * The stored answer to `key`, when one is fresh enough: the rows of the latest search of that question seen at
 * most `ttlMs` ago, back in the shape the search returns (offers and listings in their original order).
 */
export function selectFreshSearch(rows: StoredRow[], key: string, nowMs: number, ttlMs = WHERE_TO_BUY_TTL_MS): StoredSearch | null {
  const fresh = rows
    .map((r) => ({ r, d: readDetails(r.details) }))
    .filter((x): x is { r: StoredRow; d: WtbDetails } => x.d !== null && x.d.search === key && isFresh(x.r.observedAt.getTime(), nowMs, ttlMs));
  if (!fresh.length) return null;
  const latest = fresh.reduce((a, b) => (b.r.observedAt.getTime() > a.r.observedAt.getTime() ? b : a));
  const run = fresh.filter((x) => x.d.run === latest.d.run).sort((a, b) => a.d.rank - b.d.rank);
  const offers: BuyableOffer[] = run
    .filter((x) => x.d.list === "offer")
    .flatMap(({ r, d }) => {
      const url = r.url ?? d.checkoutUrl;
      if (!url) return [];
      return [
        {
          seller: r.sourceName,
          title: r.title,
          url,
          checkoutUrl: d.checkoutUrl ?? null,
          direct: Boolean(d.direct),
          verdict: d.verdict ?? "UNVERIFIED",
          price: decimalToNumber(r.price),
          currency: r.currency,
          sizeSeen: d.sizeSeen ?? null,
          evidence: d.evidence || r.notes || "",
          ...(d.sameRef ? { sameRef: true } : {}),
          isSelf: d.isSelf,
          // Searches stored before 2026-12-20 carry none of these: left out rather than null.
          ...(d.priceChf != null ? { priceChf: d.priceChf } : {}),
          ...(d.shipChf != null ? { shipChf: d.shipChf } : {}),
          ...(d.delivery ? { delivery: d.delivery } : {}),
        },
      ];
    });
  const listings: ShopListing[] = run
    .filter((x) => x.d.list === "listing")
    .map(({ r, d }) => ({ seller: r.sourceName, title: r.title, priceChf: decimalToNumber(r.price), url: r.url, isSelf: d.isSelf, ...(d.searchLink ? { searchLink: true } : {}) }));
  const s = latest.d;
  return { offers, listings, dropped: s.dropped, checked: s.checked, query: s.query, size: s.searchSize, notes: s.notes, at: latest.r.observedAt.toISOString() };
}

/** Resolves to null when `ms` passes first; a late rejection of `p` is swallowed, never unhandled. */
export async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([p.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

function warn(what: string, err: unknown) {
  if (isMissingTableError(err)) return; // before the migration: expected, nothing to say
  console.warn(`[where-to-buy] ${what}:`, err instanceof Error ? err.message : String(err));
}

/** The fresh stored answer, or null (none, too old, no table, database slow or down). */
export async function readFreshSearch(db: PriceDb, q: { key: string; gtin: string | null; now?: Date; ttlMs?: number; timeoutMs?: number }): Promise<StoredSearch | null> {
  const now = q.now ?? new Date();
  const ttlMs = q.ttlMs ?? WHERE_TO_BUY_TTL_MS;
  const read = db.priceObservation
    .findMany({
      where: {
        gtin: normalizeGtin(q.gtin),
        sourceKind: { in: ["google_shopping", "shop_page"] },
        observedAt: { gte: new Date(now.getTime() - ttlMs) },
        details: { path: ["search"], equals: q.key },
      },
      orderBy: { observedAt: "desc" },
      take: 300,
    })
    .catch((err: unknown) => {
      warn("stored answer unreadable", err);
      return null;
    });
  const rows = await within(read, q.timeoutMs ?? 2_500);
  return rows ? selectFreshSearch(rows, q.key, now.getTime(), ttlMs) : null;
}

/** Keeps every offer and listing of a search. Returns the rows written, or null when they could not be (logged). */
export async function recordSearch(db: PriceDb, rec: SearchRecord, opts: { timeoutMs?: number } = {}): Promise<number | null> {
  const rows = observationsFromSearch(rec);
  if (!rows.length) return 0;
  const write = recordPriceObservations(db, rows).catch((err: unknown) => {
    warn("observations not kept", err);
    return null;
  });
  return within(write, opts.timeoutMs ?? 2_500);
}
