import { prisma } from "@/app/lib/prisma";
import { withTransientDbRetry } from "@/galaxus/exports/transientDbRetry";

/**
 * Detect rows deleted from a feed snapshot table WITHOUT pulling every key.
 *
 * Why: `loadSnapshotCsv` keeps the snapshot on local disk and only pulls rows newer than a
 * watermark. Deletes (patch removes keys the live export stopped emitting) show up as a
 * row-count mismatch, which used to trigger a key-only pull of ALL ~1.66M keys (~45 MB per
 * scope, ~2 pulls per feed run). Keys are 17-char ASCII, so grouping by a 10-char prefix
 * gives ~10k buckets (~200 KB): only buckets whose count differs from the cache need their
 * keys pulled (~150 keys each).
 *
 * Rows the cache lacks: a differing bucket can also hold keys the cache never saw (insert
 * committed between the caller's incremental pull and this check, or stamped with an
 * `updatedAt` older than the watermark). Those keys are returned in `missingKeys` so the
 * caller fetches just these rows by primary key. They used to make the count check fail and
 * trigger a full reload of the table (~585 pages, ~230k disk blocks) about 12 times a day.
 *
 * Fail-safe: the caller verifies `rows.size === dbRowCount` afterwards (`dbRowCount` = what
 * this reconcile saw in the DB) and falls back to a full reload on any drift, so a wrong diff
 * can never serve stale rows silently.
 */
export const SNAPSHOT_BUCKET_PREFIX_LEN = 10;
/** More differing buckets than this → just pull all keys (cheaper than a huge ANY list). */
export const SNAPSHOT_MAX_DIFF_BUCKETS = 2000;

export type SnapshotTableName = "GalaxusFeedStockSnapshot" | "GalaxusFeedOfferSnapshot";

// Closed set: these names are interpolated into SQL (identifiers cannot be bound).
const ALLOWED_TABLES: ReadonlySet<string> = new Set([
  "GalaxusFeedStockSnapshot",
  "GalaxusFeedOfferSnapshot",
]);

export function bucketOfKey(key: string, len = SNAPSHOT_BUCKET_PREFIX_LEN): string {
  return key.slice(0, len);
}

export function countByBucket(keys: Iterable<string>, len = SNAPSHOT_BUCKET_PREFIX_LEN): Map<string, number> {
  const out = new Map<string, number>();
  for (const key of keys) {
    const b = bucketOfKey(key, len);
    out.set(b, (out.get(b) ?? 0) + 1);
  }
  return out;
}

/** Buckets whose row count differs between cache and DB (including buckets present on one side only). */
export function diffBuckets(cache: Map<string, number>, db: Map<string, number>): string[] {
  const diff: string[] = [];
  for (const [bucket, count] of db) {
    if ((cache.get(bucket) ?? 0) !== count) diff.push(bucket);
  }
  for (const [bucket, count] of cache) {
    if (!db.has(bucket) && count > 0) diff.push(bucket);
  }
  return diff;
}

export type SnapshotBucketReconcileResult = {
  removed: number;
  bucketsPulled: number;
  keysPulled: number;
  /** Keys present in `table` (in a differing bucket) but absent from `rows`. */
  missingKeys: string[];
  /**
   * Row count of `table` as seen by this reconcile: per-bucket counts for the buckets that
   * matched, pulled keys for the others. `rows.size` must equal it once `missingKeys` are added.
   */
  dbRowCount: number;
};

/**
 * Remove from `rows` the keys that no longer exist in `table`, and report the keys `table` has
 * that `rows` lacks. Returns `null` when the cheap path is not applicable (caller must use the
 * full key pull).
 */
export async function reconcileDeletedKeysByBucket(
  table: SnapshotTableName,
  rows: Map<string, unknown>
): Promise<SnapshotBucketReconcileResult | null> {
  if (!ALLOWED_TABLES.has(table)) return null;
  const prismaAny = prisma as any;
  const len = SNAPSHOT_BUCKET_PREFIX_LEN;

  const dbBucketRows: Array<{ b: string | null; c: number | bigint }> = await withTransientDbRetry(
    "snapshot-bucket-counts",
    () =>
      prismaAny.$queryRawUnsafe(
        `SELECT left("providerKey", ${len}) AS b, count(*)::int AS c FROM "${table}" GROUP BY 1`
      )
  );
  const dbBuckets = new Map<string, number>();
  let dbTotal = 0;
  for (const row of dbBucketRows) {
    dbBuckets.set(String(row.b ?? ""), Number(row.c));
    dbTotal += Number(row.c);
  }

  const differing = diffBuckets(countByBucket(rows.keys(), len), dbBuckets);
  if (differing.length === 0) {
    return { removed: 0, bucketsPulled: 0, keysPulled: 0, missingKeys: [], dbRowCount: dbTotal };
  }
  if (differing.length > SNAPSHOT_MAX_DIFF_BUCKETS) return null;

  const keyRows: Array<{ providerKey: string }> = await withTransientDbRetry(
    "snapshot-bucket-key-pull",
    () =>
      prismaAny.$queryRawUnsafe(
        `SELECT "providerKey" FROM "${table}" WHERE left("providerKey", ${len}) = ANY($1::text[])`,
        differing
      )
  );
  const keep = new Set(keyRows.map((r) => r.providerKey));
  const differingSet = new Set(differing);
  let removed = 0;
  for (const key of Array.from(rows.keys())) {
    if (differingSet.has(bucketOfKey(key, len)) && !keep.has(key)) {
      rows.delete(key);
      removed += 1;
    }
  }
  const missingKeys: string[] = [];
  for (const key of keep) {
    if (!rows.has(key)) missingKeys.push(key);
  }
  let differingDbCount = 0;
  for (const bucket of differing) differingDbCount += dbBuckets.get(bucket) ?? 0;
  return {
    removed,
    bucketsPulled: differing.length,
    keysPulled: keyRows.length,
    missingKeys,
    dbRowCount: dbTotal - differingDbCount + keep.size,
  };
}
