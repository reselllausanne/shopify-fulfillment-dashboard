import { Prisma } from "@prisma/client";
import { prismaDirect } from "@/app/lib/prisma";
import { pickGalaxusProductImageList } from "@/galaxus/exports/productImages";
import { hasAbsoluteImageUrl } from "@/galaxus/exports/variantImagePresence";

/**
 * Full-catalog scan for the Galaxus stock/offer exports, every table read in HEAP order.
 *
 * The historical scan paged VariantMapping by `id DESC` (random UUIDs) and let Prisma load the
 * 5 000 SupplierVariant rows of each page with `supplierVariantId IN (…)`. Random UUID order
 * means every row sits on a different heap page: one page of 5 000 mappings touched ~5 000
 * SupplierVariant heap pages + ~20 000 index pages, so one export read the 3 GB table about
 * seven times over, all of it random IO (the two top statements of the whole database).
 *
 * Any index lookup between the two tables keeps that random IO (first version of this file:
 * SupplierVariant by block range, mappings by `supplierVariantId IN (…)` — measured on
 * production at 14.7 s and ~8 000 disk reads per range, i.e. no real gain). So here NO index
 * is used at all. Each table is read once with TID range scans (`ctid` block ranges):
 *   1. eligible VariantMapping rows (filter in SQL) → slim objects keyed by supplierVariantId
 *   2. KickDBVariant, then KickDBProduct → only the rows those mappings point to are kept
 *   3. SupplierVariant → joined in memory, handed to `onPage`, dropped from the map
 *
 * A ctid is only stable inside one snapshot (an UPDATE moves the row), so the whole scan runs
 * in one REPEATABLE READ transaction: every row is seen exactly once, as of scan start.
 *
 * Opt-in: GALAXUS_FEED_HEAP_SCAN=1 (default off = `id DESC` paging).
 */
export const FEED_HEAP_SCAN_CHUNK_BLOCKS = 640;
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

export type StringInterner = <T>(field: string, value: T) => T;

/**
 * Sizes of one product repeat the same name, brand and image URLs, and every row of a page
 * arrives as its own copy of those strings: the 2.6 M variant objects of a full export then
 * hold hundreds of MB of duplicates. The interner hands back the first copy seen.
 * A field whose values turn out to be mostly unique stops being interned (its table would
 * only cost memory).
 */
export function createStringInterner(options?: { probeEvery?: number; minHitRate?: number }): StringInterner {
  const probeEvery = Math.max(1, options?.probeEvery ?? 100_000);
  const minHitRate = options?.minHitRate ?? 0.3;
  const tables = new Map<string, { known: Map<string, string> | null; seen: number; hits: number }>();
  return <T>(field: string, value: T): T => {
    if (typeof value !== "string" || value.length === 0) return value;
    let table = tables.get(field);
    if (!table) {
      table = { known: new Map(), seen: 0, hits: 0 };
      tables.set(field, table);
    }
    if (!table.known) return value;
    table.seen += 1;
    const first = table.known.get(value);
    if (first !== undefined) {
      table.hits += 1;
      return first as unknown as T;
    }
    table.known.set(value, value);
    if (table.seen % probeEvery === 0 && table.hits / table.seen < minHitRate) table.known = null;
    return value;
  };
}

const INTERNED_VARIANT_FIELDS = [
  "deliveryType",
  "supplierProductName",
  "supplierBrand",
  "supplierProductType",
  "sizeRaw",
  "hostedImageUrl",
  "sourceImageUrl",
  "imageSyncStatus",
] as const;

/**
 * Same keys as FEED_VARIANT_SELECT_GATE_NO_IMAGES, plus `hasImageSignal` when it can be decided
 * from the row itself — the rule of attachHasImageSignalToMappings, applied while the row is
 * in hand: an absolute image URL, else (rows without any URL, whose `images` came along)
 * pickGalaxusProductImageList. `images` is never put on the object: attaching then deleting
 * it would turn 1.5 M variant objects into V8 dictionary-mode objects (+~1 GB of heap).
 * Rows left undecided (a non-absolute URL) go through the usual presence query.
 */
export function supplierVariantFromHeapRow(
  row: HeapVariantRow,
  options?: { supplierVariantId?: string; intern?: StringInterner }
): Record<string, unknown> {
  const variant: Record<string, unknown> = {
    // The mapping already holds this string: share it instead of keeping a second copy.
    supplierVariantId: options?.supplierVariantId ?? row.supplierVariantId,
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
  if (hasAbsoluteImageUrl(variant)) {
    variant.hasImageSignal = true;
  } else if (row.imagesLoaded === true) {
    variant.hasImageSignal =
      pickGalaxusProductImageList({
        images: row.images,
        sourceImageUrl: row.sourceImageUrl,
        hostedImageUrl: row.hostedImageUrl,
        imageSyncStatus: row.imageSyncStatus,
      }).length > 0;
  }
  const intern = options?.intern;
  if (intern) {
    for (const field of INTERNED_VARIANT_FIELDS) variant[field] = intern(field, variant[field]);
  }
  return variant;
}

function tidLiteral(block: number): string {
  return `(${Math.floor(block)},0)`;
}

async function readHeapRange(tx: any, range: HeapBlockRange, extraFields: string[] = []): Promise<HeapVariantRow[]> {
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
      END AS "images"${columnList("sv", extraFields)}
    FROM "public"."SupplierVariant" sv
    WHERE sv.ctid >= ${tidLiteral(range.from)}::tid
      ${upper}
  `);
}

export type FeedHeapScanStats = {
  mappingsPreloaded: number;
  kickdbVariants: number;
  kickdbProducts: number;
  chunks: number;
  variantsRead: number;
  mappings: number;
  preloadMs: number;
  ms: number;
};

const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9]*$/;

/** Columns asked for by a Prisma `kickdbVariant` select: `{ sizeEu: true, product: { select: { name: true } } }`. */
export function kickdbColumnsFromSelect(select: Record<string, unknown>): {
  variantFields: string[];
  productFields: string[];
  wantsProduct: boolean;
} {
  const productSelect = (select?.product as { select?: Record<string, unknown> } | undefined)?.select;
  const variantFields = Object.keys(select ?? {}).filter((key) => key !== "product" && select[key] === true);
  const productFields = productSelect
    ? Object.keys(productSelect).filter((key) => productSelect[key] === true)
    : [];
  for (const field of [...variantFields, ...productFields]) {
    if (!IDENTIFIER_RE.test(field)) throw new Error(`feed heap scan: unsupported column name "${field}"`);
  }
  return { variantFields, productFields, wantsProduct: Boolean(productSelect) };
}

export function columnList(alias: string, fields: string[]): Prisma.Sql {
  return Prisma.raw(fields.map((field) => `, ${alias}."${field}"`).join(""));
}

export function tidRange(alias: string, range: HeapBlockRange): Prisma.Sql {
  const column = Prisma.raw(`${alias}.ctid`);
  return range.to === null
    ? Prisma.sql`${column} >= ${tidLiteral(range.from)}::tid`
    : Prisma.sql`${column} >= ${tidLiteral(range.from)}::tid AND ${column} < ${tidLiteral(range.to)}::tid`;
}

/** Block ranges sized for ~15–25k rows per statement on each table. */
const MAPPING_CHUNK_BLOCKS = 640;
const KICKDB_VARIANT_CHUNK_BLOCKS = 640;
const KICKDB_PRODUCT_CHUNK_BLOCKS = 2560;

/**
 * Calls `onPage` with mappings shaped exactly like the historical
 * `variantMapping.findMany({ select: { id, gtin, updatedAt, supplierVariantId, supplierVariant, kickdbVariant } })`
 * pages — same rows, different order. Pair it with createOrderIndependentGtinElection.
 *
 * Memory: one slim object per eligible mapping (the same object the election keeps as
 * `candidate.mapping`), one object per referenced KickDB variant and ONE per KickDB product
 * (shared by all its mappings; the Prisma pages built a copy per mapping). Map entries are
 * dropped as soon as their SupplierVariant row has been handed over.
 */
export async function scanFeedMappingsInHeapOrder(params: {
  /** buildFeedMappingsWhereSql(...) — the feed filter on `VariantMapping vm`, applied in Postgres. */
  mappingsWhereSql: Prisma.Sql;
  /** Prisma select for the `kickdbVariant` relation (differs between stock and offer). */
  kickdbVariantSelect: Record<string, unknown>;
  onPage: (mappings: any[]) => Promise<void> | void;
  /** More columns than the stock and offer exports need, put on the mapping / on its supplierVariant. */
  extraMappingFields?: string[];
  extraVariantFields?: string[];
  /** Test seam; defaults to the session-mode client (a long transaction must not sit on the pooler). */
  client?: any;
  chunkBlocks?: number;
  logTag?: string;
}): Promise<FeedHeapScanStats> {
  const client = params.client ?? (prismaDirect as any);
  const tag = params.logTag ?? "[GALAXUS][EXPORT]";
  const startedAt = Date.now();
  const stats: FeedHeapScanStats = {
    mappingsPreloaded: 0,
    kickdbVariants: 0,
    kickdbProducts: 0,
    chunks: 0,
    variantsRead: 0,
    mappings: 0,
    preloadMs: 0,
    ms: 0,
  };
  const { variantFields, productFields, wantsProduct } = kickdbColumnsFromSelect(params.kickdbVariantSelect);
  const extraMappingFields = params.extraMappingFields ?? [];
  const extraVariantFields = params.extraVariantFields ?? [];
  for (const field of [...extraMappingFields, ...extraVariantFields]) {
    if (!IDENTIFIER_RE.test(field)) throw new Error(`feed heap scan: unsupported column name "${field}"`);
  }

  await client.$transaction(
    async (tx: any) => {
      // First statement of the transaction: takes the snapshot every later statement reuses.
      const sizeRows: Array<Record<string, number | bigint>> = await tx.$queryRaw(Prisma.sql`
        SELECT
          (pg_relation_size('"public"."SupplierVariant"'::regclass) / current_setting('block_size')::int)::int AS "variantBlocks",
          (pg_relation_size('"public"."VariantMapping"'::regclass) / current_setting('block_size')::int)::int AS "mappingBlocks",
          (pg_relation_size('"public"."KickDBVariant"'::regclass) / current_setting('block_size')::int)::int AS "kickdbVariantBlocks",
          (pg_relation_size('"public"."KickDBProduct"'::regclass) / current_setting('block_size')::int)::int AS "kickdbProductBlocks"
      `);
      const sizes = sizeRows?.[0] ?? {};

      // 1. Eligible mappings, keyed by the SupplierVariant they point to.
      const mappingBySupplierVariantId = new Map<string, any>();
      const kickdbVariantById = new Map<string, Record<string, unknown>>();
      for (const range of heapScanBlockRanges(Number(sizes.mappingBlocks ?? 0), MAPPING_CHUNK_BLOCKS)) {
        const rows: Array<{
          id: string;
          gtin: string | null;
          updatedAt: Date;
          supplierVariantId: string;
          kickdbVariantId: string | null;
        }> = await tx.$queryRaw(Prisma.sql`
          SELECT vm."id", vm."gtin", vm."updatedAt", vm."supplierVariantId", vm."kickdbVariantId"${columnList("vm", extraMappingFields)}
          FROM "public"."VariantMapping" vm
          WHERE ${tidRange("vm", range)}
            AND vm."supplierVariantId" IS NOT NULL
            AND ${params.mappingsWhereSql}
        `);
        for (const row of rows) {
          let kickdbVariant: Record<string, unknown> | null = null;
          if (row.kickdbVariantId) {
            kickdbVariant = kickdbVariantById.get(row.kickdbVariantId) ?? null;
            if (!kickdbVariant) {
              kickdbVariant = {};
              for (const field of variantFields) kickdbVariant[field] = null;
              if (wantsProduct) kickdbVariant.product = null;
              kickdbVariantById.set(row.kickdbVariantId, kickdbVariant);
            }
          }
          const mapping: Record<string, unknown> = {
            id: row.id,
            gtin: row.gtin,
            updatedAt: row.updatedAt,
            supplierVariantId: row.supplierVariantId,
            supplierVariant: null,
            kickdbVariant,
          };
          for (const field of extraMappingFields) mapping[field] = (row as Record<string, unknown>)[field] ?? null;
          mappingBySupplierVariantId.set(row.supplierVariantId, mapping);
        }
      }
      stats.mappingsPreloaded = mappingBySupplierVariantId.size;
      console.info(`${tag} heap scan: mappings preloaded`, {
        mappings: stats.mappingsPreloaded,
        kickdbVariantsReferenced: kickdbVariantById.size,
        ms: Date.now() - startedAt,
      });

      // 2. KickDB variants those mappings point to (entries leave the map once filled), then products.
      const kickdbProductById = new Map<string, Record<string, unknown>>();
      if (kickdbVariantById.size > 0 && (variantFields.length > 0 || wantsProduct)) {
        for (const range of heapScanBlockRanges(Number(sizes.kickdbVariantBlocks ?? 0), KICKDB_VARIANT_CHUNK_BLOCKS)) {
          const rows: Array<Record<string, unknown>> = await tx.$queryRaw(Prisma.sql`
            SELECT kv."id", kv."productId"${columnList("kv", variantFields)}
            FROM "public"."KickDBVariant" kv
            WHERE ${tidRange("kv", range)}
          `);
          for (const row of rows) {
            const id = String(row.id);
            const kickdbVariant = kickdbVariantById.get(id);
            if (!kickdbVariant) continue;
            for (const field of variantFields) kickdbVariant[field] = row[field] ?? null;
            if (wantsProduct) {
              const productId = String(row.productId);
              let product = kickdbProductById.get(productId);
              if (!product) {
                product = {};
                for (const field of productFields) product[field] = null;
                kickdbProductById.set(productId, product);
              }
              kickdbVariant.product = product;
            }
            kickdbVariantById.delete(id);
            stats.kickdbVariants += 1;
          }
        }
      }
      // Cannot happen inside one snapshot (FK), but never hand out a half-built relation.
      const missingKickdbVariants = new Set<Record<string, unknown>>(kickdbVariantById.values());
      kickdbVariantById.clear();

      if (kickdbProductById.size > 0 && productFields.length > 0) {
        for (const range of heapScanBlockRanges(Number(sizes.kickdbProductBlocks ?? 0), KICKDB_PRODUCT_CHUNK_BLOCKS)) {
          const rows: Array<Record<string, unknown>> = await tx.$queryRaw(Prisma.sql`
            SELECT kp."id"${columnList("kp", productFields)}
            FROM "public"."KickDBProduct" kp
            WHERE ${tidRange("kp", range)}
          `);
          for (const row of rows) {
            const id = String(row.id);
            const product = kickdbProductById.get(id);
            if (!product) continue;
            for (const field of productFields) product[field] = row[field] ?? null;
            kickdbProductById.delete(id);
            stats.kickdbProducts += 1;
          }
        }
      }
      const missingKickdbProducts = kickdbProductById.size;
      kickdbProductById.clear();
      stats.preloadMs = Date.now() - startedAt;
      console.info(`${tag} heap scan: KickDB preloaded`, {
        kickdbVariants: stats.kickdbVariants,
        kickdbProducts: stats.kickdbProducts,
        missingKickdbVariants: missingKickdbVariants.size,
        missingKickdbProducts,
        ms: stats.preloadMs,
      });

      // 3. SupplierVariant in physical order, joined in memory.
      const intern = createStringInterner();
      const ranges = heapScanBlockRanges(Number(sizes.variantBlocks ?? 0), params.chunkBlocks);
      for (const range of ranges) {
        const rows = await readHeapRange(tx, range, extraVariantFields);
        stats.chunks += 1;
        stats.variantsRead += rows.length;

        const mappings: any[] = [];
        for (const row of rows) {
          const id = String(row?.supplierVariantId ?? "");
          const mapping = id ? mappingBySupplierVariantId.get(id) : undefined;
          if (!mapping) continue;
          mappingBySupplierVariantId.delete(id);
          mapping.supplierVariant = supplierVariantFromHeapRow(row, {
            supplierVariantId: mapping.supplierVariantId,
            intern,
          });
          for (const field of extraVariantFields) {
            mapping.supplierVariant[field] = (row as unknown as Record<string, unknown>)[field] ?? null;
          }
          if (missingKickdbVariants.size > 0 && missingKickdbVariants.has(mapping.kickdbVariant)) {
            mapping.kickdbVariant = null;
          }
          mappings.push(mapping);
        }
        stats.mappings += mappings.length;
        if (mappings.length > 0) await params.onPage(mappings);

        if (stats.chunks % 25 === 0 || range.to === null) {
          console.info(`${tag} heap scan progress`, {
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
