/**
 * 90-day offer history (clicks, cost, conversions, value), aggregated per offer and per
 * Shopify product.
 *
 * Two sources with the same output:
 *  - "api" (default): one read-only GAQL query on shopping_performance_view, the source
 *    ads_product_daily is copied from. No DB IO.
 *  - "db": ads_product_daily, one statement per day through the leading `date` column of
 *    ads_product_daily_key. Measured 2026-12-10: one day = 18.4k rows, 3.4 s, ~49 MB read
 *    from disk (the nightly 14-day rewrite scatters a day's rows over ~18k pages), so a
 *    first 90-day read is ~4 GB of IO on a DB with IO incidents. Settled days are cached
 *    under tmp/, so only the first run pays it. Use it off-peak.
 *
 * Impression-only rows carry no spend and no conversions and are dropped.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { resolveAdsConfig } from "@/adsanalytics/config";
import { addDays, defaultEndDate } from "@/adsanalytics/dates";
import { searchRows } from "@/adsanalytics/google/adsClient";
import type { MarketGapDb } from "@/adsanalytics/marketGap/db";
import { sleep } from "@/adsanalytics/marketGap/db";
import { emptyMetrics, type Metrics } from "@/adsanalytics/marketGap/familyStats";
import { parseShopifyOfferId } from "@/adsanalytics/marketGap/gapMath";

export type HistorySource = "api" | "db";

export type OfferHistory = Metrics & {
  offerId: string;
  productId: string | null;
  title: string;
  brand: string;
  /** First non-empty custom_label_0 seen (the study's category input for apparel). */
  customLabel0: string;
  /** custom_label_0 = in_store on any row of the window (the study's in-store test). */
  inStoreSeen: boolean;
};

export type HistoryResult = {
  source: HistorySource;
  start: string;
  end: string;
  offers: Map<string, OfferHistory>;
  /** Per Shopify product (all sizes). */
  products: Map<string, Metrics>;
  total: Metrics;
  note: string;
};

/** [offerIdLower, productId, title, brand, customLabel0 (lower), clicks, costChf, conversions, valueChf] */
export type AggRow = [string, string | null, string, string, string, number, number, number, number];

function hasActivity(r: AggRow): boolean {
  return r[5] > 0 || r[6] > 0 || r[7] > 0 || r[8] > 0;
}

/** Fold rows (any grain, any order) into per-offer and per-product totals. Pure. */
export function aggregateHistory(rows: Iterable<AggRow>): Pick<HistoryResult, "offers" | "products" | "total"> {
  const offers = new Map<string, OfferHistory>();
  const products = new Map<string, Metrics>();
  const total = emptyMetrics();
  for (const r of rows) {
    if (!hasActivity(r)) continue;
    const [rawId, rawProduct, title, brand, label0, clicks, costChf, conversions, valueChf] = r;
    const offerId = rawId.toLowerCase();
    const productId = rawProduct || parseShopifyOfferId(offerId)?.productId || null;
    let o = offers.get(offerId);
    if (!o) {
      o = { offerId, productId, title: "", brand: "", customLabel0: "", inStoreSeen: false, ...emptyMetrics() };
      offers.set(offerId, o);
    }
    o.clicks += clicks;
    o.costChf += costChf;
    o.conversions += conversions;
    o.valueChf += valueChf;
    const ca0 = (label0 ?? "").trim().toLowerCase();
    if (ca0 === "in_store") o.inStoreSeen = true;
    if (!o.customLabel0 && ca0) o.customLabel0 = ca0;
    if (!o.title && title) o.title = title;
    if (!o.brand && brand) o.brand = brand;
    if (productId) {
      const p = products.get(productId) ?? emptyMetrics();
      p.clicks += clicks;
      p.costChf += costChf;
      p.conversions += conversions;
      p.valueChf += valueChf;
      products.set(productId, p);
    }
    total.clicks += clicks;
    total.costChf += costChf;
    total.conversions += conversions;
    total.valueChf += valueChf;
  }
  return { offers, products, total };
}

async function readGz<T>(file: string, maxAgeHours: number | null): Promise<T | null> {
  try {
    if (maxAgeHours != null) {
      const info = await stat(file);
      if (Date.now() - info.mtimeMs > maxAgeHours * 3_600_000) return null;
    }
    return JSON.parse(gunzipSync(await readFile(file)).toString("utf8")) as T;
  } catch {
    return null;
  }
}

async function writeGz(file: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, gzipSync(Buffer.from(JSON.stringify(payload), "utf8")));
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function historyApiQuery(start: string, end: string): string {
  return [
    "SELECT segments.product_item_id, segments.product_title, segments.product_brand,",
    "segments.product_custom_attribute0, metrics.clicks, metrics.cost_micros,",
    "metrics.conversions, metrics.conversions_value",
    "FROM shopping_performance_view",
    `WHERE segments.date BETWEEN '${start}' AND '${end}'`,
    "AND metrics.impressions > 0",
  ].join(" ");
}

/** shopping_performance_view over [end - days + 1, end], end = yesterday (account days). */
export async function loadHistoryFromAds(opts: {
  days: number;
  cacheDir: string;
  maxAgeHours: number;
  refresh: boolean;
  log: (msg: string) => void;
  end?: string;
}): Promise<HistoryResult> {
  const end = opts.end ?? defaultEndDate();
  const start = addDays(end, -(opts.days - 1));
  const file = path.join(opts.cacheDir, `history-api-${start}-${end}.json.gz`);
  let rows = opts.refresh ? null : await readGz<AggRow[]>(file, opts.maxAgeHours);
  const fromCache = rows != null;
  if (!rows) {
    rows = [];
    const t0 = Date.now();
    let seen = 0;
    for await (const row of searchRows(resolveAdsConfig(), historyApiQuery(start, end), { timeoutMs: 300_000 })) {
      seen += 1;
      const s = (row.segments ?? {}) as Record<string, unknown>;
      const m = (row.metrics ?? {}) as Record<string, unknown>;
      const r: AggRow = [
        String(s.productItemId ?? "").toLowerCase(),
        null,
        String(s.productTitle ?? ""),
        String(s.productBrand ?? ""),
        String(s.productCustomAttribute0 ?? "").trim().toLowerCase(),
        num(m.clicks),
        num(m.costMicros) / 1e6,
        num(m.conversions),
        num(m.conversionsValue),
      ];
      if (r[0] && hasActivity(r)) rows.push(r);
      if (seen % 50_000 === 0) {
        opts.log(`history (api): ${seen} rows read, ${rows.length} active (${Math.round((Date.now() - t0) / 1000)} s)`);
      }
    }
    await writeGz(file, rows);
  }
  return {
    source: "api",
    start,
    end,
    ...aggregateHistory(rows),
    note: `shopping_performance_view ${start}..${end}${fromCache ? " (cached today)" : ""}`,
  };
}

const DAY_SQL = `
  SELECT lower(offer_id) AS offer_id,
         max(shopify_product_id)::text AS product_id,
         max(title) AS title,
         max(brand) AS brand,
         CASE WHEN bool_or(custom_attr0 = 'in_store') THEN 'in_store' ELSE max(custom_attr0) END AS ca0,
         sum(clicks)::float8 AS clicks,
         sum(cost_micros)::float8 / 1e6 AS cost_chf,
         sum(conversions)::float8 AS conversions,
         sum(conversion_value)::float8 AS value_chf
  FROM ads_product_daily
  WHERE date = $1::date
    AND (clicks > 0 OR cost_micros > 0 OR conversions > 0 OR conversion_value > 0)
  GROUP BY lower(offer_id)`;

/** ads_product_daily over the `days` ending at its last loaded date. */
export async function loadHistoryFromDb(
  db: MarketGapDb,
  opts: { days: number; settledAfterDays: number; cacheDir: string; pauseMs: number; log: (msg: string) => void }
): Promise<HistoryResult> {
  const maxRow = await db.read<{ max: string | null }>(
    "ads_product_daily.max_date",
    `SELECT to_char(max(date), 'YYYY-MM-DD') AS max FROM ads_product_daily`
  );
  const end = maxRow[0]?.max;
  if (!end) throw new Error("ads_product_daily is empty");
  const start = addDays(end, -(opts.days - 1));
  const settledBefore = addDays(end, -(opts.settledAfterDays - 1));
  const dir = path.join(opts.cacheDir, "ads-daily");

  const all: AggRow[] = [];
  let daysRead = 0;
  let daysFromCache = 0;
  for (let day = start; day <= end; day = addDays(day, 1)) {
    const file = path.join(dir, `${day}.json.gz`);
    const settled = day < settledBefore;
    let rows = settled ? await readGz<AggRow[]>(file, null) : null;
    if (rows) {
      daysFromCache += 1;
    } else {
      const raw = await db.read<{
        offer_id: string;
        product_id: string | null;
        title: string | null;
        brand: string | null;
        ca0: string | null;
        clicks: number;
        cost_chf: number;
        conversions: number;
        value_chf: number;
      }>(`ads_product_daily.day ${day}`, DAY_SQL, [day]);
      rows = raw.map((r) => [
        r.offer_id,
        r.product_id,
        r.title ?? "",
        r.brand ?? "",
        (r.ca0 ?? "").toLowerCase(),
        num(r.clicks),
        num(r.cost_chf),
        num(r.conversions),
        num(r.value_chf),
      ]);
      daysRead += 1;
      if (settled) await writeGz(file, rows);
      if (daysRead % 10 === 0) opts.log(`history (db): ${daysRead} days read (at ${day})`);
      await sleep(opts.pauseMs);
    }
    all.push(...rows);
  }
  return {
    source: "db",
    start,
    end,
    ...aggregateHistory(all),
    note: `ads_product_daily ${start}..${end}: ${daysRead} days read, ${daysFromCache} from cache`,
  };
}
