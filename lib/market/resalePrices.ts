/**
 * What a pair sells for elsewhere, for the store scanner (Théo, 2026-12-22): the real sales of the last 180 days
 * on StockX (this size) and GOAT (this size), and the shop prices Google Shopping shows today. From these, one
 * resale estimate: the median of the sales medians (Google only when no sale is known).
 *
 * Sources: pckt.sh cached catalogue (StockX and GOAT sales of the US market, in USD: pckt's DE StockX sales read
 * far above the asks, 158 EUR for a 89 USD Dunk), SerpAPI Google
 * Shopping CH (by barcode, else by style code). eBay is not read: its sold listings are only open through eBay's
 * own Marketplace Insights API (access on request), SerpAPI no longer filters on sold.
 *
 * Cost of one lookup: about 2 to 4 pckt credits and one SerpAPI search; cached 6 h per style and size.
 *
 *   GOAT_USD_CHF     default 0.8 (shared with goatWatch)
 */
import { convertEuToUs } from "@/lib/stockxAutoCheckout/sizeUsFallback";
import { normGoatSize, normSku, pickGoatProduct, type GoatProduct } from "@/lib/stockxBuyer/goatWatch";

export const SALES_WINDOW_DAYS = 180;
const DAY = 86_400_000;
/** Pages of sales read per source at most (StockX 20 a page, GOAT 100). */
const STOCKX_PAGES = 5;
const GOAT_PAGES = 3;
const CACHE_MS = 6 * 3_600_000;

export type Sale = { amount: number; at: string };

export type SalesSummary = {
  /** Sales kept (inside the window). */
  count: number;
  medianChf: number | null;
  averageChf: number | null;
  minChf: number | null;
  maxChf: number | null;
  /** Days between the oldest kept sale and now. */
  days: number | null;
};

export type MarketLine = {
  source: "stockx" | "goat" | "google";
  /** Sales (StockX, GOAT) or shop prices shown today (Google). */
  kind: "sales" | "offers";
  summary: SalesSummary;
  /** StockX / GOAT: lowest ask today for this size, CHF. */
  askChf?: number | null;
  url?: string | null;
  /** Why there is nothing, in a few words. */
  missing?: string | null;
};

export type MarketPrices = {
  styleColor: string | null;
  sizeEu: string | null;
  lines: MarketLine[];
  /** Median of the sales medians; Google's median when no sale is known. */
  estimateChf: number | null;
  estimateFrom: "sales" | "offers" | null;
  at: string;
};

const round = (n: number) => Math.round(n * 100) / 100;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const empty = (): SalesSummary => ({ count: 0, medianChf: null, averageChf: null, minChf: null, maxChf: null, days: null });

/** Pure: the sales of the window, converted to CHF. */
export function summarizeSales(sales: Sale[], rate: number, now: Date, windowDays = SALES_WINDOW_DAYS): SalesSummary {
  const from = now.getTime() - windowDays * DAY;
  const kept = sales.filter((s) => Number.isFinite(s.amount) && s.amount > 0 && Date.parse(s.at) >= from);
  if (!kept.length) return empty();
  const chf = kept.map((s) => s.amount * rate);
  const oldest = Math.min(...kept.map((s) => Date.parse(s.at)));
  return {
    count: kept.length,
    medianChf: round(median(chf)!),
    averageChf: round(chf.reduce((a, b) => a + b, 0) / chf.length),
    minChf: round(Math.min(...chf)),
    maxChf: round(Math.max(...chf)),
    days: Math.max(1, Math.round((now.getTime() - oldest) / DAY)),
  };
}

/** Pure: the shop prices (CHF) as a summary; "days" stays null (prices of today). */
export function summarizeOffers(pricesChf: number[]): SalesSummary {
  const xs = pricesChf.filter((n) => Number.isFinite(n) && n > 0);
  if (!xs.length) return empty();
  return { count: xs.length, medianChf: round(median(xs)!), averageChf: round(xs.reduce((a, b) => a + b, 0) / xs.length), minChf: round(Math.min(...xs)), maxChf: round(Math.max(...xs)), days: null };
}

/** Pure: prices under half or over twice the median dropped (accessories, bundles, misread listings). */
export function trimOutliers(xs: number[]): number[] {
  const m = median(xs.filter((n) => Number.isFinite(n) && n > 0));
  return m == null ? [] : xs.filter((n) => n >= m / 2 && n <= m * 2);
}

/** Pure: the resale estimate. Sales first (a line counts once it has a sale), Google only without any sale. */
export function resaleEstimate(lines: MarketLine[]): { chf: number | null; from: MarketPrices["estimateFrom"] } {
  const sold = lines.filter((l) => l.kind === "sales" && l.summary.count > 0 && l.summary.medianChf != null).map((l) => l.summary.medianChf!);
  if (sold.length) return { chf: round(median(sold)!), from: "sales" };
  const offers = lines.find((l) => l.kind === "offers" && l.summary.medianChf != null);
  return offers ? { chf: offers.summary.medianChf, from: "offers" } : { chf: null, from: null };
}

const squashSize = (s: string | null | undefined) =>
  String(s ?? "")
    .toUpperCase()
    .replace(/^EU\s*/, "")
    .replace(",", ".")
    .replace(/\s*1\/3$/, ".33")
    .replace(/\s*2\/3$/, ".67")
    .replace(/\s*1\/2$/, ".5")
    .trim();

/** Pure: the StockX variant of an EU size ("EU 42.5"), matched on its EU label. */
export function stockxVariantForEu<V extends { id: string; sizes?: Array<{ size?: string; type?: string }> | null }>(variants: V[], sizeEu: string): V | null {
  const want = squashSize(sizeEu);
  if (!want) return null;
  return variants.find((v) => (v.sizes ?? []).some((s) => s.type === "eu" && squashSize(s.size) === want)) ?? null;
}

// ---------------------------------------------------------------------------
// Sources (pckt, SerpAPI). Each never throws: a failure is a line with `missing`.
// ---------------------------------------------------------------------------

type StockxSearchRow = { id?: string; sku?: string | null; slug?: string | null };
type StockxVariant = { id: string; sizes?: Array<{ size?: string; type?: string }> | null; price?: Array<{ type?: string; market?: string; lowest_ask?: number | null }> | null };
type StockxProduct = { id?: string; slug?: string | null; variants?: StockxVariant[] | null };
type StockxSaleRow = { amount?: number; created_at?: string; currency?: string };
type GoatSaleRow = { size?: string | number; amount?: number; purchased_at?: string };

const asList = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : Array.isArray((v as { data?: unknown })?.data) ? ((v as { data: T[] }).data) : Array.isArray((v as { items?: unknown })?.items) ? ((v as { items: T[] }).items) : []);

const usdChf = () => {
  const n = Number(process.env.GOAT_USD_CHF ?? 0.8);
  return Number.isFinite(n) && n > 0 ? n : 0.8;
};
const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 80);

async function stockxLine(styleColor: string, sizeEu: string, now: Date): Promise<MarketLine> {
  const line: MarketLine = { source: "stockx", kind: "sales", summary: empty() };
  try {
    const { pcktClient } = await import("@/pckt/client");
    const client = pcktClient();
    const rows = asList<StockxSearchRow>(await client.get("/v1/catalog/stockx/search", { query: styleColor, market: "DE" }));
    const hit = rows.find((r) => normSku(r.sku) === normSku(styleColor));
    if (!hit?.id) return { ...line, missing: "pas sur StockX" };
    const product = await client.get<StockxProduct>("/v1/catalog/stockx/product", { id: hit.id, market: "CH" });
    line.url = hit.slug ? `https://stockx.com/${hit.slug}` : null;
    const variant = stockxVariantForEu(product?.variants ?? [], sizeEu);
    if (!variant) return { ...line, missing: `taille EU ${sizeEu} inconnue sur StockX` };
    const ask = (variant.price ?? []).find((p) => p.type === "STANDARD" && p.market === "CH")?.lowest_ask;
    line.askChf = typeof ask === "number" && ask > 0 ? ask : null;
    const sales: Sale[] = [];
    const from = now.getTime() - SALES_WINDOW_DAYS * DAY;
    let cursor: string | undefined;
    for (let page = 0; page < STOCKX_PAGES; page += 1) {
      const got = asList<StockxSaleRow>(await client.get("/v1/catalog/stockx/sales", { id: hit.id, variant_id: variant.id, market: "US", ...(cursor ? { cursor } : {}) }));
      for (const s of got) if (typeof s.amount === "number" && s.created_at) sales.push({ amount: s.amount, at: s.created_at });
      const last = got.at(-1)?.created_at;
      if (!last || got.length < 20 || Date.parse(last) < from) break;
      cursor = last;
    }
    line.summary = summarizeSales(sales, usdChf(), now);
    if (!line.summary.count) line.missing = "aucune vente sur 180 jours";
    return line;
  } catch (e) {
    return { ...line, missing: `StockX illisible (${msg(e)})` };
  }
}

async function goatLine(styleColor: string, sizeEu: string, title: string | null, now: Date): Promise<MarketLine> {
  const line: MarketLine = { source: "goat", kind: "sales", summary: empty() };
  try {
    const sizeUs = convertEuToUs(sizeEu, { title });
    if (!sizeUs) return { ...line, missing: "taille US inconnue" };
    const { fetchGoatProductsViaPckt, pickGoatVariant } = await import("@/lib/stockxBuyer/goatWatch");
    const product: GoatProduct | null = pickGoatProduct(await fetchGoatProductsViaPckt(styleColor), styleColor);
    if (!product || product.id == null) return { ...line, missing: "pas sur GOAT" };
    line.url = product.url ?? null;
    // GOAT names a women's style "Wmns" where our title may not: its US size is then on the women's chart.
    const women = /\b(wmns|women'?s?)\b/i;
    const us = women.test(product.name ?? "") && !women.test(title ?? "") ? (convertEuToUs(sizeEu, { title, genderHint: "women" }) ?? sizeUs) : sizeUs;
    const v = pickGoatVariant(product, us);
    line.askChf = v?.lowest_ask ? round(Number(v.lowest_ask) * usdChf()) : null;
    const { pcktClient } = await import("@/pckt/client");
    const client = pcktClient();
    const want = normGoatSize(us);
    const sales: Sale[] = [];
    const from = now.getTime() - SALES_WINDOW_DAYS * DAY;
    let cursor: string | undefined;
    for (let page = 0; page < GOAT_PAGES; page += 1) {
      const got = asList<GoatSaleRow>(await client.get("/v1/catalog/goat/sales", { id: String(product.id), market: "US", page_size: 100, ...(cursor ? { cursor } : {}) }));
      for (const s of got) if (normGoatSize(s.size) === want && typeof s.amount === "number" && s.purchased_at) sales.push({ amount: s.amount, at: s.purchased_at });
      const last = got.at(-1)?.purchased_at;
      if (!last || got.length < 100 || Date.parse(last) < from) break;
      cursor = last;
    }
    line.summary = summarizeSales(sales, usdChf(), now);
    if (!line.summary.count) line.missing = "aucune vente de cette taille sur la période lue";
    return line;
  } catch (e) {
    return { ...line, missing: `GOAT illisible (${msg(e)})` };
  }
}

async function googleLine(gtin: string | null, styleColor: string, name: string | null): Promise<MarketLine> {
  const line: MarketLine = { source: "google", kind: "offers", summary: empty() };
  try {
    const { googleShoppingSource } = await import("@/market-pricing/sources/googleShopping");
    if (!googleShoppingSource.isEnabled()) return { ...line, missing: "pas de clé SerpAPI" };
    const r = await googleShoppingSource.lookup({ gtin: gtin ?? styleColor, title: name, brand: null, category: "sneakers", queryTerm: styleColor, selfSellerNames: ["Resell Lausanne"] });
    // Same article only (its style code or its words in the listing's title), then far-off prices dropped.
    const { looksLikeArticle } = await import("@/lib/orderbook/buyElsewhere");
    const style = normSku(styleColor);
    const offers = r.offers.filter((o) => !o.isSelf && o.priceChf != null && (normSku(o.title).includes(style) || (name ? looksLikeArticle(name, o.title) : false)));
    line.summary = summarizeOffers(trimOutliers(offers.map((o) => o.priceChf!)));
    line.url = `https://www.google.com/search?tbm=shop&q=${encodeURIComponent(gtin ?? styleColor)}`;
    if (!line.summary.count) line.missing = r.ok ? "aucune offre" : `Google illisible (${r.error ?? "?"})`;
    return line;
  } catch (e) {
    return { ...line, missing: `Google illisible (${msg(e)})` };
  }
}

const cache = new Map<string, { until: number; value: Promise<MarketPrices> }>();
/** A source that failed is asked again after this, not after 6 h. */
const RETRY_MS = 5 * 60_000;

/** The market of one pair (style + EU size); cached 6 h. */
export function marketPrices(input: { styleColor: string; sizeEu: string; gtin: string | null; name: string | null; now?: Date }): Promise<MarketPrices> {
  const key = `${normSku(input.styleColor)}|${squashSize(input.sizeEu)}`;
  const hit = cache.get(key);
  if (hit && Date.now() < hit.until) return hit.value;
  const now = input.now ?? new Date();
  const value = Promise.all([
    stockxLine(input.styleColor, input.sizeEu, now),
    goatLine(input.styleColor, input.sizeEu, input.name, now),
    googleLine(input.gtin, input.styleColor, input.name),
  ]).then((lines) => {
    const e = resaleEstimate(lines);
    return { styleColor: input.styleColor, sizeEu: input.sizeEu, lines, estimateChf: e.chf, estimateFrom: e.from, at: now.toISOString() };
  });
  const entry = { until: Date.now() + CACHE_MS, value };
  cache.set(key, entry);
  value.then(
    (m) => {
      if (m.lines.some((l) => /illisible/.test(l.missing ?? ""))) entry.until = Date.now() + RETRY_MS;
    },
    () => cache.delete(key)
  );
  return value;
}
