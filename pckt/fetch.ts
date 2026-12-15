/**
 * Read-only fetch helpers (no DB). Kept apart from ingest.ts so the KicksDB client
 * facade can import them without a module cycle.
 */
import { pcktClient } from "./client";
import { toCompatProductPayload, type CompatProductPayload } from "./compat";
import { snapshotFromCatalogProduct, type StockxProductSnapshot } from "./snapshot";

/** Cached product on the configured market as a normalized snapshot. */
export async function fetchPcktProductSnapshot(idOrSlug: string): Promise<StockxProductSnapshot> {
  const client = pcktClient();
  const product = await client.getCatalogProduct(idOrSlug);
  return snapshotFromCatalogProduct(product, client.market);
}

/** Same, rendered in the KicksDB product shape stored in `KickDBProduct.rawJson`. */
export async function fetchPcktProductCompat(idOrSlug: string): Promise<CompatProductPayload> {
  return toCompatProductPayload(await fetchPcktProductSnapshot(idOrSlug));
}
