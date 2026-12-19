import { warehouseGalaxusMirrorMode } from "@/lib/warehouseChannelStock/config";

type Env = Record<string, string | undefined>;
export type CatalogMode = "off" | "shadow" | "live";

const word = (env: Env, k: string) => String(env[k] ?? "").trim().toLowerCase();
const ON = ["1", "true", "yes", "on"];

/**
 * WAREHOUSE_GALAXUS_CATALOG: off | shadow | live.
 *  - shadow: statuses and online lookups only (the page tells what would happen); no catalogue row is written.
 *  - live: our catalogue rows (WHS_) are written and pushed. Needs the warehouse mirror live too (the quantities
 *    come from it); otherwise it runs as shadow.
 */
export function warehouseGalaxusCatalogMode(env: Env = process.env): CatalogMode {
  const v = word(env, "WAREHOUSE_GALAXUS_CATALOG");
  if (v === "shadow") return "shadow";
  if ([...ON, "live"].includes(v)) return warehouseGalaxusMirrorMode(env) === "live" ? "live" : "shadow";
  return "off";
}

/** Barcodes looked up online per pass (each costs up to three SerpAPI calls and one shop read). */
export function enrichPerPass(env: Env = process.env): number {
  const n = Number(env.WAREHOUSE_GALAXUS_CATALOG_ENRICH_PER_PASS ?? 6);
  return Number.isFinite(n) ? Math.max(0, Math.min(50, Math.floor(n))) : 6;
}

/** Run the catalogue pass every N mirror passes (the mirror ticks every 2 minutes). */
export function catalogEveryTicks(env: Env = process.env): number {
  const n = Number(env.WAREHOUSE_GALAXUS_CATALOG_EVERY ?? 3);
  return Number.isFinite(n) ? Math.max(1, Math.min(60, Math.floor(n))) : 3;
}

/** Minimum time between two product-file patches for our rows (a scoped snapshot rebuild). */
export function masterPatchMinutes(env: Env = process.env): number {
  const n = Number(env.WAREHOUSE_GALAXUS_CATALOG_MASTER_PATCH_MIN ?? 20);
  return Number.isFinite(n) ? Math.max(5, Math.min(24 * 60, Math.floor(n))) : 20;
}

/** Wait after a product-file upload before counting a row in it (the upload reads the snapshot for ~30 minutes). */
export const PRODUCT_UPLOAD_MARGIN_MS = 90 * 60_000;
/** A barcode nothing was found for online is looked up again after this. */
export const ENRICH_RETRY_MS = 24 * 3_600_000;
/** Found data is refreshed after this (pictures change, shop renamed the product). */
export const ENRICH_REFRESH_MS = 7 * 24 * 3_600_000;
