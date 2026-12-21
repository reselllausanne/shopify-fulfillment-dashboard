/**
 * Read-only DB signals for the market-gap plan. Every query is an index lookup:
 *  - ChannelListingState by externalVariantId (indexed), chunked <= 2000 ids, joined to
 *    SupplierVariant (unique supplierVariantId) -> VariantMapping (unique supplierVariantId)
 *    -> KickDBVariant (pk) -> KickDBProduct (pk). Same join as the validation study.
 *  - physical warehouse stock: ShopifyVariantLocationStock via (sourceType, available).
 *  - explorer kills: ads_explorer_batch_models (12k rows).
 *  - the job's own label ledger (ads_market_gap_labels), absent until its migration runs.
 */
import type { MarketGapDb } from "@/adsanalytics/marketGap/db";
import { chunk, sleep } from "@/adsanalytics/marketGap/db";

export type VariantSignals = {
  clsStatus: string | null;
  lastPushedPriceChf: number | null;
  supplierVariantId: string | null;
  /** SupplierVariant.standardBuyPrice ?? price: the stored all-in StockX buy. */
  storedBuyChf: number | null;
  supplierStock: number | null;
  /** SupplierVariant.lastSyncAt: last time the stored price/stock CHANGED. */
  askChangedAt: Date | null;
  kickdbProductId: string | null;
  urlKey: string | null;
  kickdbName: string | null;
  retailColumnUsd: number | null;
  /** traitsJson, only when the retailPrice column is empty (for the trait fallback). */
  traits: unknown;
  /** KickDBProduct.lastFetchedAt: last pckt/KickDB read, stamped even when nothing changed. */
  askReadAt: Date | null;
};

const VARIANT_SQL = `
  SELECT DISTINCT ON (cls."externalVariantId")
         cls."externalVariantId" AS gid,
         cls.status AS cls_status,
         cls."lastPushedPrice"::float8 AS lpp,
         cls."supplierVariantId" AS svid,
         sv."standardBuyPrice"::float8 AS sb,
         sv.price::float8 AS sv_price,
         sv.stock AS sv_stock,
         sv."lastSyncAt" AS sv_sync,
         kp.id AS kp_id,
         kp."urlKey" AS url_key,
         kp.name AS kp_name,
         kp."retailPrice" AS retail,
         CASE WHEN coalesce(kp."retailPrice", 0) > 0 THEN NULL ELSE kp."traitsJson" END AS traits,
         kp."lastFetchedAt" AS kp_last
  FROM "ChannelListingState" cls
  LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = cls."supplierVariantId"
  LEFT JOIN "VariantMapping" vm ON vm."supplierVariantId" = cls."supplierVariantId"
  LEFT JOIN "KickDBVariant" kv ON kv.id = vm."kickdbVariantId"
  LEFT JOIN "KickDBProduct" kp ON kp.id = kv."productId"
  WHERE cls."externalVariantId" = ANY($1::text[]) AND cls.channel = 'SHOPIFY'
  ORDER BY cls."externalVariantId", (cls."supplierVariantId" IS NULL), cls."lastSyncedAt" DESC NULLS LAST`;

export function variantGid(variantId: string): string {
  return `gid://shopify/ProductVariant/${variantId}`;
}

function n(value: unknown): number | null {
  if (value == null) return null;
  const x = Number(value);
  return Number.isFinite(x) ? x : null;
}

/** Shopify variant id (numeric string) -> signals. Variants without a listing row are absent. */
export async function loadVariantSignals(
  db: MarketGapDb,
  variantIds: string[],
  opts: { chunkSize: number; pauseMs: number; log: (msg: string) => void }
): Promise<Map<string, VariantSignals>> {
  const out = new Map<string, VariantSignals>();
  const ids = [...new Set(variantIds.filter((v) => /^\d+$/.test(v)))];
  const parts = chunk(ids, opts.chunkSize);
  let i = 0;
  for (const part of parts) {
    i += 1;
    const rows = await db.read<Record<string, unknown>>(
      `variant signals ${i}/${parts.length}`,
      VARIANT_SQL,
      [part.map(variantGid)]
    );
    for (const r of rows) {
      const variantId = String(r.gid ?? "").split("/").pop() ?? "";
      const sb = n(r.sb);
      const svPrice = n(r.sv_price);
      out.set(variantId, {
        clsStatus: r.cls_status == null ? null : String(r.cls_status),
        lastPushedPriceChf: n(r.lpp),
        supplierVariantId: r.svid == null ? null : String(r.svid),
        storedBuyChf: sb != null && sb > 0 ? sb : svPrice,
        supplierStock: n(r.sv_stock),
        askChangedAt: (r.sv_sync as Date | null) ?? null,
        kickdbProductId: r.kp_id == null ? null : String(r.kp_id),
        urlKey: r.url_key == null ? null : String(r.url_key),
        kickdbName: r.kp_name == null ? null : String(r.kp_name),
        retailColumnUsd: n(r.retail),
        traits: r.traits ?? null,
        askReadAt: (r.kp_last as Date | null) ?? null,
      });
    }
    if (i % 5 === 0 || i === parts.length) opts.log(`variant signals: ${i}/${parts.length} chunks (${out.size} found)`);
    if (i < parts.length) await sleep(opts.pauseMs);
  }
  return out;
}

/** Shopify variant id -> units on hand in our own (physical) locations. */
export async function loadPhysicalStock(db: MarketGapDb): Promise<Map<string, number>> {
  const rows = await db.read<{ gid: string; units: number }>(
    "physical stock",
    `SELECT "shopifyVariantId" AS gid, sum(available)::int AS units
     FROM "ShopifyVariantLocationStock"
     WHERE "sourceType" = 'physical' AND available > 0
     GROUP BY 1`
  );
  const out = new Map<string, number>();
  for (const r of rows) out.set(String(r.gid).split("/").pop() ?? "", Number(r.units) || 0);
  return out;
}

/** Shopify product ids the explorer routed (or is routing) to ADS_EXCLUDED. */
export async function loadExplorerKilledProducts(db: MarketGapDb): Promise<Set<string>> {
  const rows = await db.read<{ pid: string }>(
    "explorer kills",
    `SELECT DISTINCT shopify_product_id::text AS pid
     FROM ads_explorer_batch_models
     WHERE destination = 'ADS_EXCLUDED' OR pending_destination = 'ADS_EXCLUDED'`
  );
  return new Set(rows.map((r) => r.pid));
}

export type LedgerRow = {
  offerId: string;
  contentLanguage: string;
  labelIndex: number;
  labelValue: string;
  bucket: string;
  planHash: string;
  status: string;
};

/** Ledger statuses where the job may have a label live in Merchant (so it may undo it). */
export const LEDGER_OWNED_STATUSES = ["active", "pending", "failed"] as const;

/**
 * Rows of the job's own ledger that may still have a label live (a "failed" write can
 * have reached Merchant before the error). `present: false` until the migration runs.
 */
export async function loadLedger(db: MarketGapDb): Promise<{ present: boolean; rows: LedgerRow[] }> {
  try {
    const rows = await db.read<Record<string, unknown>>(
      "ledger",
      `SELECT offer_id, content_language, label_index, label_value, bucket, plan_hash, status
       FROM ads_market_gap_labels WHERE status = ANY($1::text[])`,
      [[...LEDGER_OWNED_STATUSES]]
    );
    return {
      present: true,
      rows: rows.map((r) => ({
        offerId: String(r.offer_id).toLowerCase(),
        contentLanguage: String(r.content_language),
        labelIndex: Number(r.label_index),
        labelValue: String(r.label_value),
        bucket: String(r.bucket),
        planHash: String(r.plan_hash),
        status: String(r.status),
      })),
    };
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return { present: false, rows: [] };
    throw err;
  }
}
