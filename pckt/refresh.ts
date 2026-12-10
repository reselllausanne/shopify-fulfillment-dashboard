/**
 * Price/stock refresh of known products through pckt.sh, in the result shape the
 * Galaxus ops job and the keep-current worker expect from `refreshStxProductsByKickdbProductIds`.
 * 20 products per 0.4-credit call instead of one full product fetch each.
 */
import { prisma } from "@/app/lib/prisma";
import type { StxSyncResult } from "@/galaxus/jobs/stxSync";
import { ingestPcktPricesForProducts } from "./ingest";

/**
 * pckt's cache only changes in waves (the change feed names every product of a wave), so a
 * product fetched since the last wave returns identical data. Callers that re-refresh on
 * their own schedule (Galaxus hot sellers, order pipeline) skip products fresher than this.
 */
export function pcktRefetchMinAgeHours(): number {
  const n = Number(process.env.PCKT_REFETCH_MIN_AGE_HOURS ?? 2);
  return Number.isFinite(n) && n >= 0 ? n : 2;
}

/** Ids whose stored product is older than `minAgeHours` (or unknown). */
export async function filterStaleKickdbProductIds(productIds: string[], minAgeHours: number): Promise<string[]> {
  const ids = Array.from(new Set(productIds.map((s) => String(s ?? "").trim()).filter(Boolean)));
  if (ids.length === 0 || minAgeHours <= 0) return ids;
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "kickdbProductId" AS id FROM "KickDBProduct"
     WHERE "kickdbProductId" = ANY($1::text[])
       AND "lastFetchedAt" IS NOT NULL
       AND "lastFetchedAt" >= NOW() - ($2::float * INTERVAL '1 hour')`,
    ids,
    minAgeHours
  );
  const fresh = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !fresh.has(id));
}

export async function refreshStxPricesViaPckt(
  productIds: string[],
  options: { minAgeHours?: number } = {}
): Promise<StxSyncResult> {
  const startedAt = Date.now();
  const minAge = options.minAgeHours ?? pcktRefetchMinAgeHours();
  const stale = await filterStaleKickdbProductIds(productIds, minAge);
  const skippedFresh = productIds.length - stale.length;
  if (skippedFresh > 0) {
    console.info("[pckt][refresh] skipped products fetched recently", { requested: productIds.length, skippedFresh, minAgeHours: minAge });
  }
  const res = await ingestPcktPricesForProducts(stale);
  if (res.errors.length > 0 || res.absent.length > 0) {
    console.warn("[pckt][refresh] partial", {
      requested: res.requested,
      updated: res.updated,
      unchanged: res.unchanged,
      fullFetched: res.fullFetched,
      absent: res.absent.length,
      errors: res.errors.slice(0, 3),
    });
  }
  return {
    failedProductIds: res.errors.map((e) => e.productId),
    processedProducts: res.updated + res.unchanged + res.fullFetched,
    processedVariants: res.supplierVariantsTouched,
    created: 0,
    updated: res.supplierVariantsTouched,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    stockZeroed: res.stockZeroed,
    productsSeen: res.requested + skippedFresh,
    durationMs: Date.now() - startedAt,
  };
}
