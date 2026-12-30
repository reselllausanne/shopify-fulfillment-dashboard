import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma, prismaDirect } from "@/app/lib/prisma";
import { heapScanBlockRanges, tidRange } from "@/galaxus/exports/feedHeapScan";
import { withTransientDbRetry } from "@/galaxus/exports/transientDbRetry";
import {
  SNAPSHOT_BUCKET_PREFIX_LEN,
  SNAPSHOT_MAX_DIFF_BUCKETS,
  countByBucket,
  diffBuckets,
} from "@/galaxus/exports/snapshotDeleteReconcile";

/**
 * Master/specs snapshot rebuild writer: upsert only changed rows, sweep what disappeared.
 *
 * Replaces "DELETE all (900k master + 3M specs) → INSERT all" which cost hours of WAL/index
 * churn per rebuild and left both tables empty (and the snapshot flagged not-ready, so master
 * uploads fell back to the live full-catalog export) for the whole materialize phase.
 *
 * Only `rebuildMasterSpecsSnapshot` writes these tables (no live patches), so no race guard is
 * needed. Semantics kept from createMany(skipDuplicates): first occurrence of a key wins.
 * Tables are never truncated; a crash leaves a consistent superset of old/new rows.
 */

type MasterTable = "GalaxusFeedMasterSnapshot";
type SpecsTable = "GalaxusFeedSpecsSnapshot";

export const MASTER_SPECS_DIFF_CHUNK = 2000;
const DELETE_CHUNK = 2000;
const SEP = "\u0000";

export type MasterRowInput = {
  providerKey: string;
  gtin: string | null;
  supplierKey: string | null;
  rowJson: Record<string, string>;
};

export type SpecsRowInput = {
  providerKey: string;
  specificationKey: string;
  rowJson: Record<string, string>;
};

/** 48 bits of an md5, the same number in SQL (md5Number) and here. */
const HASH_SEP = "\u0001";
function hash48(text: string): number {
  return Number.parseInt(createHash("md5").update(text, "utf8").digest("hex").slice(0, 12), 16);
}
const md5Number = (text: string) => `('x' || left(md5(${text}), 12))::bit(48)::bigint`;

export function masterRowHash(row: MasterRowInput, headers: readonly string[]): number {
  return hash48([row.gtin ?? "", row.supplierKey ?? "", ...headers.map((h) => row.rowJson[h] ?? "")].join(HASH_SEP));
}
export function specsRowHash(row: SpecsRowInput): number {
  return hash48([row.specificationKey, row.rowJson.SpecificationValue ?? ""].join(HASH_SEP));
}

export class MasterSpecsDiffWriter {
  readonly seenMaster = new Set<string>();
  readonly seenSpecs = new Set<string>();
  masterWritten = 0;
  specsWritten = 0;
  /** What the tables hold, one number per product; set by loadStoredHashes. */
  private storedMaster: Map<string, number> | null = null;
  private storedSpecs: Map<string, number> | null = null;
  private masterHeaders: readonly string[] = [];

  /**
   * Reads both tables once, in disk order, so that unchanged rows are not sent back to Postgres: the upsert below looks
   * every key up on disk even when nothing changed, and 90 % of the 10.7 M rows do not change from one day to the next.
   */
  async loadStoredHashes(masterHeaders: readonly string[], client: any = prismaDirect): Promise<{ master: number; specs: number; ms: number }> {
    const started = Date.now();
    const sizes: Array<{ master: number; specs: number }> = await client.$queryRawUnsafe(
      `SELECT (pg_relation_size('"GalaxusFeedMasterSnapshot"'::regclass) / current_setting('block_size')::int)::int AS master,
              (pg_relation_size('"GalaxusFeedSpecsSnapshot"'::regclass) / current_setting('block_size')::int)::int AS specs`
    );
    const sep = "E'\\x01'";
    const masterText = [`coalesce(t."gtin", '')`, `coalesce(t."supplierKey", '')`, ...masterHeaders.map((h) => `coalesce(t."rowJson"->>'${h}', '')`)].join(", ");
    const master = new Map<string, number>();
    for (const range of heapScanBlockRanges(Number(sizes[0]?.master ?? 0), 2560)) {
      const rows: Array<{ k: string; h: number }> = await withTransientDbRetry("master-hash-range", () =>
        client.$queryRaw(Prisma.sql`
          SELECT t."providerKey" AS k, ${Prisma.raw(md5Number(`concat_ws(${sep}, ${masterText})`))}::float8 AS h
          FROM "GalaxusFeedMasterSnapshot" t WHERE ${tidRange("t", range)}`)
      );
      for (const row of rows) master.set(row.k, Number(row.h));
    }
    const specs = new Map<string, number>();
    const specsText = `concat_ws(${sep}, t."specificationKey", coalesce(t."rowJson"->>'SpecificationValue', ''))`;
    for (const range of heapScanBlockRanges(Number(sizes[0]?.specs ?? 0), 2560)) {
      // Summed per product: 48-bit numbers, a few rows each, exact in a double.
      const rows: Array<{ k: string; h: number }> = await withTransientDbRetry("specs-hash-range", () =>
        client.$queryRaw(Prisma.sql`
          SELECT t."providerKey" AS k, sum(${Prisma.raw(md5Number(specsText))})::float8 AS h
          FROM "GalaxusFeedSpecsSnapshot" t WHERE ${tidRange("t", range)} GROUP BY 1`)
      );
      for (const row of rows) specs.set(row.k, (specs.get(row.k) ?? 0) + Number(row.h));
    }
    this.masterHeaders = masterHeaders;
    this.storedMaster = master;
    this.storedSpecs = specs;
    return { master: master.size, specs: specs.size, ms: Date.now() - started };
  }

  releaseStoredHashes(): void {
    this.storedMaster = null;
    this.storedSpecs = null;
  }

  /** Returns number of distinct keys accepted from this batch (first occurrence wins). */
  async upsertMaster(rows: MasterRowInput[]): Promise<number> {
    const fresh: MasterRowInput[] = [];
    for (const row of rows) {
      if (!row.providerKey || this.seenMaster.has(row.providerKey)) continue;
      this.seenMaster.add(row.providerKey);
      fresh.push(row);
    }
    const stored = this.storedMaster;
    const changed = stored ? fresh.filter((row) => stored.get(row.providerKey) !== masterRowHash(row, this.masterHeaders)) : fresh;
    for (let i = 0; i < changed.length; i += MASTER_SPECS_DIFF_CHUNK) {
      const chunk = changed.slice(i, i + MASTER_SPECS_DIFF_CHUNK);
      const n = await withTransientDbRetry<number>("master-diff-upsert", () =>
        (prisma as any).$executeRawUnsafe(
          `INSERT INTO "GalaxusFeedMasterSnapshot" ("providerKey", "gtin", "supplierKey", "rowJson", "updatedAt")
           SELECT t.k, NULLIF(t.g, ''), NULLIF(t.s, ''), t.v::jsonb, $5::timestamp
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS t(k, g, s, v)
           ON CONFLICT ("providerKey") DO UPDATE
             SET "gtin" = EXCLUDED."gtin", "supplierKey" = EXCLUDED."supplierKey",
                 "rowJson" = EXCLUDED."rowJson", "updatedAt" = EXCLUDED."updatedAt"
             WHERE ("GalaxusFeedMasterSnapshot"."rowJson", "GalaxusFeedMasterSnapshot"."gtin", "GalaxusFeedMasterSnapshot"."supplierKey")
               IS DISTINCT FROM (EXCLUDED."rowJson", EXCLUDED."gtin", EXCLUDED."supplierKey")`,
          chunk.map((r) => r.providerKey),
          chunk.map((r) => r.gtin ?? ""),
          chunk.map((r) => r.supplierKey ?? ""),
          chunk.map((r) => JSON.stringify(r.rowJson)),
          new Date()
        )
      );
      this.masterWritten += Number(n) || 0;
    }
    return fresh.length;
  }

  async upsertSpecs(rows: SpecsRowInput[]): Promise<number> {
    const fresh: SpecsRowInput[] = [];
    for (const row of rows) {
      if (!row.providerKey || !row.specificationKey) continue;
      const id = `${row.providerKey}${SEP}${row.specificationKey}`;
      if (this.seenSpecs.has(id)) continue;
      this.seenSpecs.add(id);
      fresh.push(row);
    }
    const changed = this.changedSpecs(fresh);
    for (let i = 0; i < changed.length; i += MASTER_SPECS_DIFF_CHUNK) {
      const chunk = changed.slice(i, i + MASTER_SPECS_DIFF_CHUNK);
      const n = await withTransientDbRetry<number>("specs-diff-upsert", () =>
        (prisma as any).$executeRawUnsafe(
          `INSERT INTO "GalaxusFeedSpecsSnapshot" ("providerKey", "specificationKey", "rowJson", "updatedAt")
           SELECT t.k, t.s, t.v::jsonb, $4::timestamp
           FROM unnest($1::text[], $2::text[], $3::text[]) AS t(k, s, v)
           ON CONFLICT ("providerKey", "specificationKey") DO UPDATE
             SET "rowJson" = EXCLUDED."rowJson", "updatedAt" = EXCLUDED."updatedAt"
             WHERE "GalaxusFeedSpecsSnapshot"."rowJson" IS DISTINCT FROM EXCLUDED."rowJson"`,
          chunk.map((r) => r.providerKey),
          chunk.map((r) => r.specificationKey),
          chunk.map((r) => JSON.stringify(r.rowJson)),
          new Date()
        )
      );
      this.specsWritten += Number(n) || 0;
    }
    return fresh.length;
  }

  /** All the rows of the products whose set of properties changed; a product keeps its rows together in one batch. */
  private changedSpecs(rows: SpecsRowInput[]): SpecsRowInput[] {
    const stored = this.storedSpecs;
    if (!stored) return rows;
    const sums = new Map<string, number>();
    for (const row of rows) sums.set(row.providerKey, (sums.get(row.providerKey) ?? 0) + specsRowHash(row));
    return rows.filter((row) => stored.get(row.providerKey) !== sums.get(row.providerKey));
  }

  /** Delete rows the rebuild did not emit. Call only after the build fully succeeded. */
  async sweep(): Promise<{ masterDeleted: number; specsDeleted: number }> {
    const masterStale = await findStale("GalaxusFeedMasterSnapshot", this.seenMaster, false);
    const masterDeleted = await deleteStale("GalaxusFeedMasterSnapshot", masterStale);
    const specsStale = await findStale("GalaxusFeedSpecsSnapshot", this.seenSpecs, true);
    const specsDeleted = await deleteStale("GalaxusFeedSpecsSnapshot", specsStale);
    return { masterDeleted, specsDeleted };
  }
}

// The sweep's bucket-count GROUP BY and key-pull both seq-scan the whole snapshot table
// (master heap ~2.4GB / 2.2M rows, specs ~1.9GB / 7.1M rows). Under IO contention these exceed
// the pooler's statement_timeout and get cancelled (Postgres 57014) — which failed the entire
// nightly rebuild, so Galaxus was fed a stale master/specs CSV for days. Run them on a pinned
// session-mode connection with statement_timeout disabled so a slow scan completes instead of
// aborting the rebuild.
const SWEEP_READ_TXN_MS = Number(process.env.GALAXUS_MASTER_SPECS_SWEEP_READ_TIMEOUT_MS ?? 0) ||
  30 * 60 * 1000;

async function sweepReadNoTimeout<T>(run: (tx: any) => Promise<T>): Promise<T> {
  const client = prismaDirect as any;
  return client.$transaction(
    async (tx: any) => {
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = 0");
      return run(tx);
    },
    { timeout: SWEEP_READ_TXN_MS, maxWait: 60_000 }
  );
}

/** Stale = [providerKey] (master) or [providerKey, specificationKey] (specs). */
async function findStale(
  table: MasterTable | SpecsTable,
  seen: Set<string>,
  composite: boolean
): Promise<string[][]> {
  const len = SNAPSHOT_BUCKET_PREFIX_LEN;
  const seenProviderKeys = composite
    ? (function* () {
        for (const id of seen) yield id.slice(0, id.indexOf(SEP));
      })()
    : seen.values();

  const bucketRows: Array<{ b: string | null; c: number | bigint }> = await withTransientDbRetry(
    "master-diff-bucket-counts",
    () =>
      sweepReadNoTimeout((tx) =>
        tx.$queryRawUnsafe(
          `SELECT left("providerKey", ${len}) AS b, count(*)::int AS c FROM "${table}" GROUP BY 1`
        )
      )
  );
  const dbBuckets = new Map<string, number>();
  for (const r of bucketRows) dbBuckets.set(String(r.b ?? ""), Number(r.c));
  const differing = diffBuckets(countByBucket(seenProviderKeys, len), dbBuckets);
  if (differing.length === 0) return [];

  const full = differing.length > SNAPSHOT_MAX_DIFF_BUCKETS;
  const cols = composite ? `"providerKey", "specificationKey"` : `"providerKey"`;
  const rows: Array<{ providerKey: string; specificationKey?: string }> = await withTransientDbRetry(
    "master-diff-key-pull",
    () =>
      sweepReadNoTimeout((tx) =>
        full
          ? tx.$queryRawUnsafe(`SELECT ${cols} FROM "${table}"`)
          : tx.$queryRawUnsafe(
              `SELECT ${cols} FROM "${table}" WHERE left("providerKey", ${len}) = ANY($1::text[])`,
              differing
            )
      )
  );
  const out: string[][] = [];
  for (const r of rows) {
    const id = composite ? `${r.providerKey}${SEP}${r.specificationKey}` : r.providerKey;
    if (seen.has(id)) continue;
    out.push(composite ? [r.providerKey, String(r.specificationKey)] : [r.providerKey]);
  }
  return out;
}

async function deleteStale(table: MasterTable | SpecsTable, stale: string[][]): Promise<number> {
  const prismaAny = prisma as any;
  let deleted = 0;
  for (let i = 0; i < stale.length; i += DELETE_CHUNK) {
    const chunk = stale.slice(i, i + DELETE_CHUNK);
    const n = await withTransientDbRetry<number>("master-diff-delete", () =>
      table === "GalaxusFeedMasterSnapshot"
        ? prismaAny.$executeRawUnsafe(
            `DELETE FROM "GalaxusFeedMasterSnapshot" WHERE "providerKey" = ANY($1::text[])`,
            chunk.map((k) => k[0])
          )
        : prismaAny.$executeRawUnsafe(
            `DELETE FROM "GalaxusFeedSpecsSnapshot" s USING unnest($1::text[], $2::text[]) AS t(k, sk)
             WHERE s."providerKey" = t.k AND s."specificationKey" = t.sk`,
            chunk.map((k) => k[0]),
            chunk.map((k) => k[1])
          )
    );
    deleted += Number(n) || 0;
  }
  return deleted;
}
