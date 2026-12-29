/**
 * Read-only Google sources for the market-gap plan, cached under tmp/:
 *  - universe: Google Ads `shopping_product` (CH offers, one language): every ELIGIBLE offer
 *    (what campaigns can serve today) plus the NOT_ELIGIBLE offers whose custom_label_3 is
 *    the HOLD value. A held offer is targeted by no campaign, so Google reports it
 *    NOT_ELIGIBLE; without the second query a held offer would vanish from the next plan
 *    and could never be released. The DB copy (ads_shopping_product_current) stopped
 *    refreshing when inventory:sync started failing (last attempt 2026-10-20).
 *  - benchmark: Merchant Reports `price_competitiveness_product_view` (~92k rows).
 *  - listing trees: which custom label indexes live campaigns filter on.
 * Only googleAds:search and reports:search are called: no mutation anywhere in this file.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { resolveAdsConfig } from "@/adsanalytics/config";
import { searchAll, searchRows } from "@/adsanalytics/google/adsClient";
import { searchMerchantReportPage } from "@/adsanalytics/explorer/merchantClient";

export type UniverseOffer = {
  offerId: string;
  title: string;
  brand: string;
  priceChf: number | null;
  currency: string;
  availability: string;
  /** custom_label_0..4 as Google sees them (feed + supplemental sources). */
  labels: [string, string, string, string, string];
  /** shopping_product.status = ELIGIBLE (false: a held offer, NOT_ELIGIBLE). */
  eligible: boolean;
};

export type UniverseResult = {
  offers: UniverseOffer[];
  fetchedAt: string;
  fromCache: boolean;
  eligible: number;
  held: number;
  /** custom_label_0 = in_store offers in the same feed/language, by status. */
  inStoreByStatus: Record<string, number>;
};

export type BenchmarkRow = { priceChf: number | null; benchmarkChf: number | null };

type CacheFile<T> = { fetchedAt: string; source: string; rows: T };

async function readCache<T>(file: string, maxAgeHours: number): Promise<CacheFile<T> | null> {
  try {
    const info = await stat(file);
    if (Date.now() - info.mtimeMs > maxAgeHours * 3_600_000) return null;
    return JSON.parse(gunzipSync(await readFile(file)).toString("utf8")) as CacheFile<T>;
  } catch {
    return null;
  }
}

async function writeCache<T>(file: string, payload: CacheFile<T>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, gzipSync(Buffer.from(JSON.stringify(payload), "utf8")));
}

function str(value: unknown): string {
  return value == null ? "" : String(value);
}

function micros(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n / 10_000) / 100 : null;
}

type UniverseScope = { merchantId: string; language: string; feedLabel: string; status: string; holdValue: string };

function scopeWhere(opts: UniverseScope): string[] {
  return [
    `WHERE shopping_product.merchant_center_id = ${Number(opts.merchantId)}`,
    "AND shopping_product.channel = 'ONLINE'",
    `AND shopping_product.language_code = '${opts.language}'`,
    `AND shopping_product.feed_label = '${opts.feedLabel}'`,
  ];
}

/** "eligible": offers campaigns can serve; "held": NOT_ELIGIBLE offers carrying the HOLD label. */
export function universeQuery(opts: UniverseScope, mode: "eligible" | "held"): string {
  return [
    "SELECT shopping_product.item_id, shopping_product.title, shopping_product.brand,",
    "shopping_product.price_micros, shopping_product.currency_code, shopping_product.availability,",
    "shopping_product.custom_attribute0, shopping_product.custom_attribute1, shopping_product.custom_attribute2,",
    "shopping_product.custom_attribute3, shopping_product.custom_attribute4, shopping_product.status",
    "FROM shopping_product",
    ...scopeWhere(opts),
    mode === "eligible"
      ? `AND shopping_product.status = '${opts.status}'`
      : `AND shopping_product.status != '${opts.status}' AND shopping_product.custom_attribute3 = '${opts.holdValue}'`,
  ].join(" ");
}

export function inStoreQuery(opts: UniverseScope): string {
  return [
    "SELECT shopping_product.item_id, shopping_product.status FROM shopping_product",
    ...scopeWhere(opts),
    "AND shopping_product.custom_attribute0 = 'in_store'",
  ].join(" ");
}

export async function loadUniverse(
  opts: UniverseScope & { cacheDir: string; maxAgeHours: number; refresh: boolean; log: (msg: string) => void }
): Promise<UniverseResult> {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(opts.cacheDir, `universe-v2-${opts.feedLabel}-${opts.language}-${day}.json.gz`);
  type Cached = { offers: UniverseOffer[]; inStoreByStatus: Record<string, number> };
  const summarize = (c: Cached, fetchedAt: string, fromCache: boolean): UniverseResult => ({
    offers: c.offers,
    fetchedAt,
    fromCache,
    eligible: c.offers.filter((o) => o.eligible).length,
    held: c.offers.filter((o) => !o.eligible).length,
    inStoreByStatus: c.inStoreByStatus,
  });
  if (!opts.refresh) {
    const cached = await readCache<Cached>(file, opts.maxAgeHours);
    if (cached) return summarize(cached.rows, cached.fetchedAt, true);
  }
  const config = resolveAdsConfig();
  const offers: UniverseOffer[] = [];
  const t0 = Date.now();
  for (const mode of ["eligible", "held"] as const) {
    for await (const row of searchRows(config, universeQuery(opts, mode), { timeoutMs: 180_000 })) {
      const p = (row.shoppingProduct ?? {}) as Record<string, unknown>;
      offers.push({
        offerId: str(p.itemId),
        title: str(p.title),
        brand: str(p.brand),
        priceChf: micros(p.priceMicros),
        currency: str(p.currencyCode),
        availability: str(p.availability),
        labels: [
          str(p.customAttribute0),
          str(p.customAttribute1),
          str(p.customAttribute2),
          str(p.customAttribute3),
          str(p.customAttribute4),
        ],
        eligible: str(p.status) === opts.status,
      });
      if (offers.length % 100_000 === 0) opts.log(`universe: ${offers.length} offers read (${Math.round((Date.now() - t0) / 1000)} s)`);
    }
  }
  const inStoreByStatus: Record<string, number> = {};
  for await (const row of searchRows(config, inStoreQuery(opts), { timeoutMs: 120_000 })) {
    const status = str(((row.shoppingProduct ?? {}) as Record<string, unknown>).status) || "UNKNOWN";
    inStoreByStatus[status] = (inStoreByStatus[status] ?? 0) + 1;
  }
  const fetchedAt = new Date().toISOString();
  const payload: Cached = { offers, inStoreByStatus };
  await writeCache(file, { fetchedAt, source: universeQuery(opts, "eligible"), rows: payload });
  return summarize(payload, fetchedAt, false);
}

export const BENCHMARK_QUERY =
  "SELECT report_country_code, id, offer_id, price, benchmark_price FROM price_competitiveness_product_view WHERE report_country_code = 'CH'";

export async function loadBenchmarks(opts: {
  merchantId: string;
  cacheDir: string;
  maxAgeHours: number;
  refresh: boolean;
  log: (msg: string) => void;
}): Promise<{ byOffer: Map<string, BenchmarkRow>; rows: number; fetchedAt: string; fromCache: boolean }> {
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(opts.cacheDir, `benchmark-CH-${day}.json.gz`);
  let cached = opts.refresh ? null : await readCache<Array<[string, number | null, number | null]>>(file, opts.maxAgeHours);
  let fromCache = true;
  if (!cached) {
    fromCache = false;
    const rows: Array<[string, number | null, number | null]> = [];
    let token: string | null = null;
    let pages = 0;
    do {
      const page = await searchMerchantReportPage(opts.merchantId, BENCHMARK_QUERY, token, 5000);
      for (const r of page.results) {
        const v = (r.priceCompetitivenessProductView ?? {}) as Record<string, unknown>;
        const price = (v.price ?? {}) as Record<string, unknown>;
        const bench = (v.benchmarkPrice ?? {}) as Record<string, unknown>;
        rows.push([str(v.offerId), micros(price.amountMicros), micros(bench.amountMicros)]);
      }
      token = page.nextPageToken;
      pages += 1;
      if (pages % 5 === 0) opts.log(`benchmark: ${rows.length} rows read`);
    } while (token);
    cached = { fetchedAt: new Date().toISOString(), source: BENCHMARK_QUERY, rows };
    await writeCache(file, cached);
  }
  const byOffer = new Map<string, BenchmarkRow>();
  for (const [offerId, priceChf, benchmarkChf] of cached.rows) {
    const key = offerId.toLowerCase();
    const prev = byOffer.get(key);
    // One row per content language: keep the first one that carries a benchmark.
    if (!prev || (prev.benchmarkChf == null && benchmarkChf != null)) byOffer.set(key, { priceChf, benchmarkChf });
  }
  return { byOffer, rows: cached.rows.length, fetchedAt: cached.fetchedAt, fromCache };
}

export type TreeUsage = Map<number, { enabled: Set<string>; paused: Set<string> }>;

/** Custom-attribute values referenced by live listing trees (PMax filters + Shopping listing groups). */
export async function loadListingTreeUsage(): Promise<TreeUsage> {
  const config = resolveAdsConfig();
  const usage: TreeUsage = new Map();
  const add = (status: string, index: unknown, value: unknown) => {
    const m = /(\d)$/.exec(str(index));
    if (!m) return;
    const i = Number(m[1]);
    const entry = usage.get(i) ?? { enabled: new Set<string>(), paused: new Set<string>() };
    const v = str(value).toLowerCase();
    if (v) (status === "ENABLED" ? entry.enabled : entry.paused).add(v);
    usage.set(i, entry);
  };
  const pmax = await searchAll(
    config,
    [
      "SELECT campaign.status,",
      "asset_group_listing_group_filter.case_value.product_custom_attribute.index,",
      "asset_group_listing_group_filter.case_value.product_custom_attribute.value",
      "FROM asset_group_listing_group_filter",
      "WHERE campaign.status != 'REMOVED' AND asset_group.status != 'REMOVED'",
    ].join(" ")
  );
  for (const r of pmax.rows) {
    const c = (r.campaign ?? {}) as Record<string, unknown>;
    const f = (r.assetGroupListingGroupFilter ?? {}) as Record<string, any>;
    const ca = f.caseValue?.productCustomAttribute;
    if (ca) add(str(c.status), ca.index, ca.value);
  }
  const shopping = await searchAll(
    config,
    [
      "SELECT campaign.status,",
      "ad_group_criterion.listing_group.case_value.product_custom_attribute.index,",
      "ad_group_criterion.listing_group.case_value.product_custom_attribute.value",
      "FROM ad_group_criterion",
      "WHERE ad_group_criterion.type = 'LISTING_GROUP' AND campaign.status != 'REMOVED'",
      "AND ad_group.status != 'REMOVED' AND ad_group_criterion.status != 'REMOVED'",
    ].join(" ")
  );
  for (const r of shopping.rows) {
    const c = (r.campaign ?? {}) as Record<string, unknown>;
    const g = (r.adGroupCriterion ?? {}) as Record<string, any>;
    const ca = g.listingGroup?.caseValue?.productCustomAttribute;
    if (ca) add(str(c.status), ca.index, ca.value);
  }
  return usage;
}
