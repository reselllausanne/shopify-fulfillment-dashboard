import { Prisma } from "@prisma/client";
import { prismaDirect } from "@/app/lib/prisma";
import { FEED_HEAP_SCAN_CHUNK_BLOCKS, columnList, heapScanBlockRanges, tidRange } from "@/galaxus/exports/feedHeapScan";
import { FEED_MAPPING_INCLUDE, loadMappingsByIdsForExport } from "@/galaxus/exports/feedMappingLoader";
import type { SlimGtinWinner } from "@/galaxus/exports/gtinSelection";
import { withTransientDbRetry } from "@/galaxus/exports/transientDbRetry";

/**
 * Second reading of the product file build: the full rows of the elected articles, SupplierVariant in disk order and
 * the KickDB products kept in memory. It replaces 365 loads of 8,000 rows by random id (9 hours on 29.12.2026).
 *
 * Each range is its own statement, not one long transaction: a row rewritten during the build can move to another
 * block. Seen twice, the first one counts; never seen, it is loaded by id at the end.
 */

const PRODUCT_CHUNK_BLOCKS = 640;
const VARIANT_FIELDS = Object.keys(FEED_MAPPING_INCLUDE.supplierVariant.select);

async function tableBlocks(client: any, table: "SupplierVariant" | "KickDBProduct"): Promise<number> {
  const rows: Array<{ n: number }> = await client.$queryRaw(
    Prisma.sql`SELECT (pg_relation_size(${`"public"."${table}"`}::regclass) / current_setting('block_size')::int)::int AS n`
  );
  return Number(rows?.[0]?.n ?? 0);
}

/** Only what extractKickdbClassificationSignals reads: the full payload is 10 to 50 KB a product. */
const RAW_JSON_SIGNALS = Prisma.raw(`CASE WHEN jsonb_typeof(kp."rawJson") = 'object' THEN jsonb_strip_nulls(jsonb_build_object(
  'breadcrumbs', kp."rawJson"->'breadcrumbs',
  'product_type', kp."rawJson"->'product_type', 'productType', kp."rawJson"->'productType',
  'category', kp."rawJson"->'category',
  'secondary_category', kp."rawJson"->'secondary_category', 'secondaryCategory', kp."rawJson"->'secondaryCategory')) END`);

export async function loadKickdbProductsInHeapOrder(wanted: ReadonlySet<string>, client: any = prismaDirect): Promise<Map<string, any>> {
  const products = new Map<string, any>();
  if (wanted.size === 0) return products;
  for (const range of heapScanBlockRanges(await tableBlocks(client, "KickDBProduct"), PRODUCT_CHUNK_BLOCKS)) {
    const rows: any[] = await withTransientDbRetry("master-specs-products-range", () =>
      client.$queryRaw(Prisma.sql`
        SELECT kp."id", kp."name", kp."brand", kp."description", kp."styleId", kp."traitsJson", ${RAW_JSON_SIGNALS} AS "rawJson"
        FROM "public"."KickDBProduct" kp
        WHERE ${tidRange("kp", range)}
      `)
    );
    for (const row of rows) if (wanted.has(row.id)) products.set(row.id, row);
  }
  return products;
}

export async function readWinnersInHeapOrder(params: {
  /** One entry per elected mapping. */
  winners: Iterable<SlimGtinWinner>;
  chunkSize: number;
  onChunk: (mappings: any[]) => Promise<void>;
  client?: any;
  loadByIds?: (mappingIds: string[]) => Promise<any[]>;
}): Promise<{ read: number; loadedById: number; products: number }> {
  const client = params.client ?? (prismaDirect as any);
  const pending = new Map<string, SlimGtinWinner>();
  const byIdOnly: string[] = [];
  const productIds = new Set<string>();
  for (const winner of params.winners) {
    if (!winner.supplierVariantId || pending.has(winner.supplierVariantId)) {
      byIdOnly.push(winner.mappingId);
      continue;
    }
    pending.set(winner.supplierVariantId, winner);
    if (winner.productId) productIds.add(winner.productId);
  }
  const products = await loadKickdbProductsInHeapOrder(productIds, client);

  let read = 0;
  let buffer: any[] = [];
  const flush = async (all: boolean) => {
    while (buffer.length >= params.chunkSize || (all && buffer.length > 0)) {
      const chunk = buffer.slice(0, params.chunkSize);
      buffer = buffer.slice(params.chunkSize);
      await params.onChunk(chunk);
    }
  };

  for (const range of heapScanBlockRanges(await tableBlocks(client, "SupplierVariant"), FEED_HEAP_SCAN_CHUNK_BLOCKS)) {
    if (pending.size === 0) break;
    const rows: any[] = await withTransientDbRetry("master-specs-variants-range", () =>
      client.$queryRaw(Prisma.sql`
        SELECT sv."supplierVariantId"${columnList("sv", VARIANT_FIELDS.filter((f) => f !== "supplierVariantId"))}
        FROM "public"."SupplierVariant" sv
        WHERE ${tidRange("sv", range)}
      `)
    );
    for (const row of rows) {
      const winner = pending.get(row.supplierVariantId);
      if (!winner) continue;
      // A product created since the first reading: left to the load by id.
      if (winner.productId && !products.has(winner.productId)) continue;
      pending.delete(row.supplierVariantId);
      read += 1;
      buffer.push({
        id: winner.mappingId,
        gtin: winner.gtin,
        providerKey: winner.mappingProviderKey ?? null,
        supplierKey: winner.mappingSupplierKey ?? null,
        supplierVariantId: winner.supplierVariantId,
        supplierVariant: row,
        kickdbVariant: winner.productId ? { id: null, product: products.get(winner.productId) } : null,
      });
    }
    await flush(false);
  }
  await flush(true);

  const rest = [...byIdOnly, ...Array.from(pending.values(), (w) => w.mappingId)];
  const loadByIds = params.loadByIds ?? loadMappingsByIdsForExport;
  for (let i = 0; i < rest.length; i += 2000) {
    const mappings = await loadByIds(rest.slice(i, i + 2000));
    if (mappings.length > 0) await params.onChunk(mappings);
  }
  return { read, loadedById: rest.length, products: products.size };
}
