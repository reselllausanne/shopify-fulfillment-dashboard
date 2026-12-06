/**
 * Price/stock refresh of known products through pckt.sh, in the result shape the
 * Galaxus ops job and the keep-current worker expect from `refreshStxProductsByKickdbProductIds`.
 * 20 products per 0.4-credit call instead of one full product fetch each.
 */
import type { StxSyncResult } from "@/galaxus/jobs/stxSync";
import { ingestPcktPricesForProducts } from "./ingest";

export async function refreshStxPricesViaPckt(productIds: string[]): Promise<StxSyncResult> {
  const startedAt = Date.now();
  const res = await ingestPcktPricesForProducts(productIds);
  if (res.errors.length > 0 || res.absent.length > 0) {
    console.warn("[pckt][refresh] partial", {
      requested: res.requested,
      updated: res.updated,
      fullFetched: res.fullFetched,
      absent: res.absent.length,
      errors: res.errors.slice(0, 3),
    });
  }
  return {
    failedProductIds: res.errors.map((e) => e.productId),
    processedProducts: res.updated + res.fullFetched,
    processedVariants: res.supplierVariantsTouched,
    created: 0,
    updated: res.supplierVariantsTouched,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    stockZeroed: res.stockZeroed,
    productsSeen: res.requested,
    durationMs: Date.now() - startedAt,
  };
}
