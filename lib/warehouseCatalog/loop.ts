import { prisma } from "@/app/lib/prisma";
import type { Query } from "@/lib/warehouseChannelStock/load";
import { catalogEveryTicks, warehouseGalaxusCatalogMode } from "./config";
import { runWarehouseCatalogPass, type Exec } from "./bridge";

/**
 * Called by the warehouse mirror loop after each of its passes (lib/warehouseChannelStock/loop.ts): every Nth call runs
 * one warehouse → Galaxus catalogue pass with the real sources (shop, Google, product-file patch, feed queue).
 */

const q: Query = (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params);
const exec: Exec = (sql, params = []) => prisma.$executeRawUnsafe(sql, ...params);
const PUSH_CHUNK = 150;
let ticks = 0;
let running = false;

export async function warehouseCatalogTick(origin: string): Promise<void> {
  const mode = warehouseGalaxusCatalogMode();
  if (mode === "off" || running) return;
  ticks += 1;
  if ((ticks - 1) % catalogEveryTicks() !== 0) return;
  running = true;
  try {
    const r = await runWarehouseCatalogPass({
      q,
      exec,
      enrich: async (input) => (await import("./enrich")).enrichBarcode(input),
      patchMaster: async (providerKeys) => {
        const { rebuildMasterSpecsSnapshot } = await import("@/galaxus/exports/masterSpecsSnapshot");
        await rebuildMasterSpecsSnapshot({ supplier: "whs", providerKeys });
      },
      push: async (providerKeys) => {
        const { pushMarketplaceStockForProviderKeys } = await import("@/inventory/marketplaceStockSync");
        for (let i = 0; i < providerKeys.length; i += PUSH_CHUNK) {
          const res = await pushMarketplaceStockForProviderKeys({ providerKeys: providerKeys.slice(i, i + PUSH_CHUNK), origin, galaxusOnly: true });
          if (res.galaxus && !res.galaxus.ok) throw new Error(`Galaxus stock push not accepted: ${res.galaxus.error ?? "unknown"}`);
        }
        const { startFeedPushAsync } = await import("@/galaxus/ops/feedPipelineCore");
        await startFeedPushAsync({ origin, scope: "price", triggerSource: "inventory-sync" });
      },
    });
    const states = Object.fromEntries(Object.entries(r.byState).map(([k, v]) => [k, `${v.barcodes}/${v.pairs}`]));
    if (r.skipped) console.warn(`[warehouse-galaxus-catalog] nothing done: ${r.skipped}`);
    else
      console.info("[warehouse-galaxus-catalog] pass", {
        mode: r.mode,
        ms: r.ms,
        barcodes: r.barcodes,
        pairs: r.pairs,
        states,
        enriched: r.enriched,
        written: r.rowsWritten,
        zeroed: r.rowsZeroed,
        masterPatched: r.masterPatched,
        pushed: r.pushed,
        ...(r.errors.length ? { errors: r.errors.slice(0, 5) } : {}),
      });
  } catch (err) {
    console.error("[warehouse-galaxus-catalog] pass failed", err instanceof Error ? err.message : String(err));
  } finally {
    running = false;
  }
}
