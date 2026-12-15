#!/usr/bin/env npx tsx
/**
 * Shopify → DB location-stock mirror — VPS cron entrypoint (no HTTP curl to web).
 *
 * Recovery runs in the same pass: a restock is only sellable once the GTIN has a
 * catalog row + mapping, so mirroring without recovering would leave new physical
 * stock invisible to marketplaces until the next slow job.
 *
 * GTINs whose physical qty moved are then re-exported into the Galaxus snapshot and
 * one stock-price push is queued, so admin stock edits reach Galaxus within a run
 * instead of waiting for the nightly rebuild.
 *
 * Flags:
 *   --all-physical[=DAYS]  also patch every physical GTIN stocked now or moved in DAYS (default 14)
 *   --gtins=A,B            also patch these GTINs
 */
import { syncAllLocationsBulk } from "@/shopify/inventory/locationMirror";
import { recoverPhysicalStockForGalaxus } from "@/galaxus/jobs/physicalStockRecovery";
import { loadRecentPhysicalGtins, patchFeedForPhysicalGtins } from "@/galaxus/ops/physicalStockFeedPatch";

function readFlag(name: string): string | null {
  const arg = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!arg) return null;
  const eq = arg.indexOf("=");
  return eq >= 0 ? arg.slice(eq + 1) : "";
}

async function main() {
  const wallStarted = Date.now();
  console.info("[LOCATION-MIRROR] start", { at: new Date().toISOString() });

  const result = await syncAllLocationsBulk();

  console.info("[LOCATION-MIRROR] mirror done", {
    ...result,
    changedGtins: result.changedGtins.length,
    changedSample: result.changedGtins.slice(0, 20),
    wallMs: Date.now() - wallStarted,
  });

  let recoveryChanged = false;
  try {
    const recovery = await recoverPhysicalStockForGalaxus({
      dryRun: false,
      triggerFeedPush: false,
    });
    recoveryChanged =
      recovery.mappingInsertedOrUpdated +
        recovery.mappingRealigned +
        recovery.supplierVariantsCreated +
        recovery.supplierVariantsUpdated +
        recovery.duplicateNerRowsRemoved +
        recovery.catalogRowsHydrated >
      0;
    console.info("[LOCATION-MIRROR] recovery done", recovery);
  } catch (error) {
    console.error(
      "[LOCATION-MIRROR] recovery failed",
      error instanceof Error ? error.message : error
    );
    process.exitCode = 1;
  }

  const gtins = new Set(result.changedGtins);
  const allPhysical = readFlag("all-physical");
  if (allPhysical !== null) {
    const days = Number(allPhysical) > 0 ? Number(allPhysical) : 14;
    for (const gtin of await loadRecentPhysicalGtins(days)) gtins.add(gtin);
  }
  for (const gtin of (readFlag("gtins") ?? "").split(",")) {
    if (gtin.trim()) gtins.add(gtin.trim());
  }

  let patched = 0;
  if (gtins.size > 0) {
    try {
      const patch = await patchFeedForPhysicalGtins(Array.from(gtins));
      patched = patch.patched;
      console.info("[LOCATION-MIRROR] galaxus snapshot patch done", patch);
    } catch (error) {
      console.error(
        "[LOCATION-MIRROR] galaxus snapshot patch failed",
        error instanceof Error ? error.message : error
      );
      process.exitCode = 1;
    }
  }

  if (patched > 0 || recoveryChanged) {
    const { enqueueFeedPushTrigger } = await import("@/galaxus/ops/feedPipelineCore");
    const queued = await enqueueFeedPushTrigger({
      scope: "stock-price",
      triggerSource: "inventory-sync",
    });
    console.info("[LOCATION-MIRROR] galaxus push queued", queued);
  }

  console.info("[LOCATION-MIRROR] done", { wallMs: Date.now() - wallStarted });

  if (result && typeof result === "object" && "ok" in result && result.ok === false) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("[LOCATION-MIRROR] fatal", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
