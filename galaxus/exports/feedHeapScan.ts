import { Prisma } from "@prisma/client";
import { prismaDirect } from "@/app/lib/prisma";

/**
 * Full-catalog scan for the Galaxus stock/offer exports, in SupplierVariant HEAP order.
 *
 * The historical scan paged VariantMapping by `id DESC` (random UUIDs) and let Prisma load the
 * 5 000 SupplierVariant rows of each page with `supplierVariantId IN (…)`. Random UUID order
 * means every row sits on a different heap page: one page of 5 000 mappings touched ~5 000
 * SupplierVariant heap pages + ~20 000 index pages, so one export read the 3 GB table about
 * seven times over, all of it random IO (the two top statements of the whole database).
 *
 * Here SupplierVariant is read once, physically, with TID range scans (`ctid` block ranges:
 * 640 blocks ≈ 5 700 rows ≈ 640 sequential buffers instead of ~25 000 random ones), and the
 * mappings of those rows are looked up through the unique VariantMapping.supplierVariantId
 * index with the SAME Prisma `where` as before.
 *
 * A ctid is only stable inside one snapshot (an UPDATE moves the row), so the whole scan runs
 * in one REPEATABLE READ transaction: every row is seen exactly once, as of scan start.
 *
 * Opt-in: GALAXUS_FEED_HEAP_SCAN=1 turns it on. It is OFF by default until one full stock and
 * offer export has been compared against the `id DESC` paging on real data (2026-12-10: the
 * SQL and plans were checked on prod, the logic by unit tests, never an end-to-end run).
 */
export const FEED_HEAP_SCAN_CHUNK_BLOCKS = 640;
/** Stay far below the 32 767 bind-parameter limit of one statement. */
const MAPPING_LOOKUP_BATCH = 10_000;
const DEFAULT_TX_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export function isFeedHeapScanEnabled(): boolean {
  return String(process.env.GALAXUS_FEED_HEAP_SCAN ?? "0").trim() === "1";
}

function txTimeoutMs(): number {
  const raw = Number(process.env.GALAXUS_FEED_HEAP_SCAN_TX_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TX_TIMEOUT_MS;
}

export type HeapBlockRange = { from: number; to: number | null };

/**
 * Block ranges covering the whole table. The last range is open-ended so rows on blocks added
 * after the size was read (but visible to the snapshot) cannot be skipped.
 */
export function heapScanBlockRanges(
  totalBlocks: number,
  chunkBlocks: number = FEED_HEAP_SCAN_CHUNK_BLOCKS
): HeapBlockRange[] {
  const total = Number.isFinite(totalBlocks) && totalBlocks > 0 ? Math.floor(totalBlocks) : 0;
  const step = Math.max(1, Math.floor(chunkBlocks));
  const ranges: HeapBlockRange[] = [];
  for (let from = 0; from < total; from += step) {
    const to = from + step;
    ranges.push({ from, to: to >= total ? null : to });
  }
  if (ranges.length === 0) ranges.push({ from: 0, to: null });
  return ranges;
}

type HeapVariantRow = {
  supplierVariantId: string;
  price: unknown;
  stock: number;
  manualPrice: unknown;
  manualStock: number | null;
  manualLock: boolean;
  manualNote: string | null;
  leadTimeDays: number | null;
  deliveryType: string | null;
  suggestedRetailPriceInclVat: unknown;
  supplierProductName: string | null;
  supplierBrand: string | null;
  supplierSku: string;
  supplierProductType: string | null;
  sizeRaw: string | null;
  hostedImageUrl: string | null;
  sourceImageUrl: string | null;
  imageSyncStatus: string | null;
  imagesLoaded: boolean;
  images: unknown;
};

/**
 * Same keys as FEED_VARIANT_SELECT_GATE_NO_IMAGES. `images` is only attached when the row has
 * no image URL at all: attachHasImageSignalToMappings then evaluates presence in-process
 * (and deletes the JSON) instead of re-reading those rows from SupplierVariant.
 */
export function supplierVariantFromHeapRow(row: HeapVariantRow): Record<string, unknown> {
  const variant: Record<string, unknown> = {
    supplierVariantId: row.supplierVariantId,
    price: row.price,
    stock: row.stock,
    manualPrice: row.manualPrice,
    manualStock: row.manualStock,
    manualLock: row.manualLock,
    manualNote: row.manualNote,
    leadTimeDays: row.leadTimeDays,
    deliveryType: row.deliveryType,
    suggestedRetailPriceInclVat: row.suggestedRetailPriceInclVat,
    supplierProductName: row.supplierProductName,
    supplierBrand: row.supplierBrand,
    supplierSku: row.supplierSku,
    supplierProductType: row.supplierProductType,
    sizeRaw: row.sizeRaw,
    hostedImageUrl: row.hostedImageUrl,
    sourceImageUrl: row.sourceImageUrl,
    imageSyncStatus: row.imageSyncStatus,
  };
  if (row.imagesLoaded === true) variant.images = row.images ?? null;
  return variant;
}

function tidLiteral(block: number): string {
  return `(${Math.floor(block)},0)`;
}

async function readHeapRange(tx: any, range: HeapBlockRange): Promise<HeapVariantRow[]> {
  const upper =
    range.to === null ? Prisma.empty : Prisma.sql`AND sv.ctid < ${tidLiteral(range.to)}::tid`;
  return tx.$queryRaw(Prisma.sql`
    SELECT
      sv."supplierVariantId",
      sv."price",
      sv."stock",
      sv."manualPrice",
      sv."manualStock",
      sv."manualLock",
      sv."manualNote",
      sv."leadTimeDays",
      sv."deliveryType",
      sv."suggestedRetailPriceInclVat",
      sv."supplierProductName",
      sv."supplierBrand",
      sv."supplierSku",
      sv."supplierProductType",
      sv."sizeRaw",
      sv."hostedImageUrl",
      sv."sourceImageUrl",
      sv."imageSyncStatus",
      (sv."hostedImageUrl" IS NULL AND sv."sourceImageUrl" IS NULL) AS "imagesLoaded",
      CASE
        WHEN sv."hostedImageUrl" IS NULL AND sv."sourceImageUrl" IS NULL THEN sv."images"
      END AS "images"
    FROM "public"."SupplierVariant" sv
    WHERE sv.ctid >= ${tidLiteral(range.from)}::tid
      ${upper}
  `);
}

export type FeedHeapScanStats = {
  chunks: number;
  variantsRead: number;
  mappings: number;
  ms: number;
};

/**
 * Calls `onPage` with mappings shaped exactly like the historical
 * `variantMapping.findMany({ select: { id, gtin, updatedAt, supplierVariantId, supplierVariant, kickdbVariant } })`
 * pages — same rows, different order. Pair it with createOrderIndependentGtinElection.
 */
export async function scanFeedMappingsInHeapOrder(params: {
  /** buildFeedMappingsWhere(...) — applied unchanged to VariantMapping. */
  mappingsWhere: Record<string, unknown>;
  /** Prisma select for the `kickdbVariant` relation (differs between stock and offer). */
  kickdbVariantSelect: Record<string, unknown>;
  onPage: (mappings: any[]) => Promise<void> | void;
  /** Test seam; defaults to the session-mode client (a long transaction must not sit on the pooler). */
  client?: any;
  chunkBlocks?: number;
  logTag?: string;
}): Promise<FeedHeapScanStats> {
  const client = params.client ?? (prismaDirect as any);
  const startedAt = Date.now();
  const stats: FeedHeapScanStats = { chunks: 0, variantsRead: 0, mappings: 0, ms: 0 };

  await client.$transaction(
    async (tx: any) => {
      // First statement of the transaction: takes the snapshot every later statement reuses.
      const sizeRows: Array<{ blocks: number | bigint }> = await tx.$queryRaw(Prisma.sql`
        SELECT (pg_relation_size('"public"."SupplierVariant"'::regclass)
                / current_setting('block_size')::int)::int AS "blocks"
      `);
      const totalBlocks = Number(sizeRows?.[0]?.blocks ?? 0);
      const ranges = heapScanBlockRanges(totalBlocks, params.chunkBlocks);

      for (const range of ranges) {
        const rows = await readHeapRange(tx, range);
        stats.chunks += 1;
        stats.variantsRead += rows.length;

        for (let offset = 0; offset < rows.length; offset += MAPPING_LOOKUP_BATCH) {
          const batch = rows.slice(offset, offset + MAPPING_LOOKUP_BATCH);
          const variantById = new Map<string, Record<string, unknown>>();
          for (const row of batch) {
            const id = String(row?.supplierVariantId ?? "");
            if (id) variantById.set(id, supplierVariantFromHeapRow(row));
          }
          if (variantById.size === 0) continue;

          const mappings: any[] = await tx.variantMapping.findMany({
            where: {
              AND: [params.mappingsWhere, { supplierVariantId: { in: Array.from(variantById.keys()) } }],
            },
            select: {
              id: true,
              gtin: true,
              updatedAt: true,
              supplierVariantId: true,
              kickdbVariant: { select: params.kickdbVariantSelect },
            },
          });
          for (const mapping of mappings) {
            mapping.supplierVariant = variantById.get(String(mapping.supplierVariantId)) ?? null;
          }
          stats.mappings += mappings.length;
          if (mappings.length > 0) await params.onPage(mappings);
        }

        if (stats.chunks % 50 === 0 || range.to === null) {
          console.info(`${params.logTag ?? "[GALAXUS][EXPORT]"} heap scan progress`, {
            chunks: stats.chunks,
            ofChunks: ranges.length,
            variantsRead: stats.variantsRead,
            mappings: stats.mappings,
            ms: Date.now() - startedAt,
          });
        }
      }
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 60_000,
      timeout: txTimeoutMs(),
    }
  );

  stats.ms = Date.now() - startedAt;
  return stats;
}
