import { prisma } from "@/app/lib/prisma";
import { mirrorIntervalMs, warehouseGalaxusMirrorMode, warehouseShopifyMirrorMode } from "./config";
import type { Query } from "./load";
import { runWarehouseChannelMirror, type Exec, type MirrorPush } from "./mirror";
import { runWarehouseShopifyLeg } from "./shopify";

/**
 * Keeps WarehouseChannelStock in step with the shelves from inside the background worker
 * (scripts/workers/opsBackgroundWorker.ts). Does nothing unless WAREHOUSE_GALAXUS_MIRROR is « shadow » or « live »
 * (see ./config.ts). Without its table (migration not run) it says so and tries again every 10 minutes. On a server
 * that has the table but not the warehouse module's own tables, it only publishes what a warehouse machine wrote
 * (scripts/warehouse/galaxus-mirror-write.ts).
 */

const PUSH_CHUNK = 150;

const q: Query = (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params);
const exec: Exec = (sql, params = []) => prisma.$executeRawUnsafe(sql, ...params);

/**
 * « live » only: the changed offers are patched into the feed snapshot and the feed queue is asked for a stock
 * run, the same path as any physical stock change (inventory/marketplaceStockSync). When a pair appears, leaves
 * or is repriced, the price file changes too (delivery route, price): a price run is asked for as well.
 */
function pushThroughFeedQueue(origin: string): MirrorPush {
  return async ({ providerKeys, offerChanged }) => {
    const { pushMarketplaceStockForProviderKeys } = await import("@/inventory/marketplaceStockSync");
    // The patch asks the export for these keys in one URL: keep each call small.
    for (let i = 0; i < providerKeys.length; i += PUSH_CHUNK) {
      const result = await pushMarketplaceStockForProviderKeys({ providerKeys: providerKeys.slice(i, i + PUSH_CHUNK), origin });
      if (result.galaxus && !result.galaxus.ok) throw new Error(`Galaxus stock push not accepted: ${result.galaxus.error ?? "unknown"}`);
    }
    if (offerChanged) {
      const { startFeedPushAsync } = await import("@/galaxus/ops/feedPipelineCore");
      await startFeedPushAsync({ origin, scope: "price", triggerSource: "inventory-sync" });
    }
  };
}

/**
 * Shopify leg (WAREHOUSE_SHOPIFY_MIRROR shadow | live): the table the first leg wrote, made true on Shopify (the
 * Bussigny location, 48 h, price lock, owner). Its own report row; a failure here never touches the Galaxus leg.
 */
async function shopifyLeg(): Promise<void> {
  if (warehouseShopifyMirrorMode() === "off") return;
  try {
    const { bussignyLocation, realShopifyWriter } = await import("./shopifyWriter");
    const r = await runWarehouseShopifyLeg({ q, exec, shop: realShopifyWriter(), bussignyLocationId: bussignyLocation().id });
    if (r.skipped) console.warn(`[warehouse-shopify-stock] nothing done: ${r.skipped}`);
    else
      console.info("[warehouse-shopify-stock] pass", {
        mode: r.mode, ms: r.ms, targets: r.targets, orphans: r.orphans, resolvedNow: r.resolvedNow, notOnShopify: r.notOnShopify, ambiguous: r.ambiguous,
        pending: r.pending, applied: r.applied, failed: r.failed, ...(r.errors.length ? { errors: r.errors.slice(0, 3) } : {}),
      });
  } catch (err) {
    console.error("[warehouse-shopify-stock] pass failed", err instanceof Error ? err.message : String(err));
  }
}

export function startWarehouseChannelStockLoop(origin: string): void {
  const mode = warehouseGalaxusMirrorMode();
  if (mode === "off") {
    console.info("[warehouse-channel-stock] off (WAREHOUSE_GALAXUS_MIRROR unset)");
    return;
  }
  console.info("[warehouse-shopify-stock]", warehouseShopifyMirrorMode() === "off" ? "off (WAREHOUSE_SHOPIFY_MIRROR unset)" : `mode ${warehouseShopifyMirrorMode()}`);
  const intervalMs = mirrorIntervalMs();
  const push = pushThroughFeedQueue(origin);
  const tick = async () => {
    let next = intervalMs;
    try {
      const r = await runWarehouseChannelMirror({ q, exec, push });
      if (r.skipped && /run the migration/.test(r.skipped)) {
        console.warn(`[warehouse-channel-stock] nothing done: ${r.skipped}; retry in 10 min`);
        next = 10 * 60_000;
      } else if (r.refused) {
        console.error(`[warehouse-channel-stock] REFUSED: ${r.refused}`);
      } else {
        console.info("[warehouse-channel-stock] pass", {
          mode: r.mode,
          ms: r.ms,
          units: r.units,
          published: r.publishedUnits,
          held: r.heldUnits,
          rows: r.rows,
          notInCatalog: r.rowsNotInCatalog,
          written: r.written,
          changed: r.changedGtins.length,
          pendingPush: r.pendingPush,
          pushed: r.pushedProviderKeys.length,
          ...(r.skipped ? { note: r.skipped } : {}),
          ...(r.pushError ? { pushError: r.pushError } : {}),
          ...(r.orderBookKnown ? {} : { orderBook: "absent: no pair held back for open orders" }),
        });
      }
    } catch (err) {
      console.error("[warehouse-channel-stock] pass failed", err instanceof Error ? err.message : String(err));
    }
    try {
      await shopifyLeg();
    } finally {
      // Warehouse stock → Galaxus catalogue (our own product rows for barcodes nothing else lists), every few passes.
      // Not awaited: its online lookups must never delay the next stock pass.
      void import("@/lib/warehouseCatalog/loop")
        .then(({ warehouseCatalogTick }) => warehouseCatalogTick(origin))
        .catch((err) => console.error("[warehouse-galaxus-catalog] tick failed", err instanceof Error ? err.message : String(err)));
      setTimeout(() => void tick(), next).unref?.();
    }
  };
  console.info("[warehouse-channel-stock] loop start", { mode, intervalMs });
  setTimeout(() => void tick(), 45_000).unref?.();
}
