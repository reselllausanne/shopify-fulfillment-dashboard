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

/** Products taken off Galaxus by hand, or put back (page « Où c'est en vente »): told with « live » only, like any stock change. */
async function channelSwitches(origin: string): Promise<void> {
  try {
    const [{ tellGalaxus }, { pushMarketplaceStockForProviderKeys }] = await Promise.all([import("@/lib/channelSwitch/tellGalaxus"), import("@/inventory/marketplaceStockSync")]);
    const r = await tellGalaxus({
      q,
      exec,
      push: async (providerKeys) => {
        for (let i = 0; i < providerKeys.length; i += PUSH_CHUNK) {
          const res = await pushMarketplaceStockForProviderKeys({ providerKeys: providerKeys.slice(i, i + PUSH_CHUNK), origin, galaxusOnly: true });
          if (res.galaxus && !res.galaxus.ok) throw new Error(`Galaxus n'a pas pris l'envoi : ${res.galaxus.error ?? "raison inconnue"}`);
        }
      },
    });
    if (r.error) console.error("[channel-switch] Galaxus not told", r);
    else if (r.products) console.info("[channel-switch] Galaxus told", r);
  } catch (err) {
    console.error("[channel-switch] failed", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Shopify leg (WAREHOUSE_SHOPIFY_MIRROR shadow | live): the table the first leg wrote, made true on Shopify (the
 * Bussigny location, 48 h, price lock, owner). Its own report row; a failure here never touches the Galaxus leg.
 */
const READ_BACK_EVERY_MS = 60 * 60_000;
let readBackLastAt = 0;
async function shopifyLeg(): Promise<void> {
  if (warehouseShopifyMirrorMode() === "off") return;
  try {
    const { bussignyLocation, realShopifyWriter } = await import("./shopifyWriter");
    const readBack = Date.now() - readBackLastAt >= READ_BACK_EVERY_MS;
    const r = await runWarehouseShopifyLeg({ q, exec, shop: realShopifyWriter(), bussignyLocationId: bussignyLocation().id, readBack });
    if (readBack && !r.skipped && r.drifted != null) readBackLastAt = Date.now();
    if (r.skipped) console.warn(`[warehouse-shopify-stock] nothing done: ${r.skipped}`);
    else
      console.info("[warehouse-shopify-stock] pass", {
        mode: r.mode, ms: r.ms, targets: r.targets, orphans: r.orphans, resolvedNow: r.resolvedNow, notOnShopify: r.notOnShopify, ambiguous: r.ambiguous,
        pending: r.pending, applied: r.applied, failed: r.failed, ...(r.drifted != null ? { drifted: r.drifted, unhidden: r.unhidden } : {}), ...(r.errors.length ? { errors: r.errors.slice(0, 3) } : {}),
      });
  } catch (err) {
    console.error("[warehouse-shopify-stock] pass failed", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Shopify pages for the barcodes the mirror found nowhere (lib/warehouseChannelStock/createMissing.ts): every 10
 * minutes at most, a few models per run, never two runs at once (the StockX pipeline takes minutes per page).
 */
const CREATE_EVERY_MS = 10 * 60_000;
let createRunning = false;
let createLastAt = 0;
function createMissingTick(): void {
  if (createRunning || Date.now() - createLastAt < CREATE_EVERY_MS) return;
  createRunning = true;
  createLastAt = Date.now();
  void (async () => {
    try {
      const { createMissingMode, runCreateMissing, summarizeCreateReport } = await import("./createMissing");
      if (createMissingMode() === "off") return;
      const r = await runCreateMissing({ q, exec });
      if (r.skipped) {
        if (!/switch off/.test(r.skipped)) console.warn(`[warehouse-shopify-create] nothing done: ${r.skipped}`);
      } else if (r.groupsTried) console.info("[warehouse-shopify-create] run", summarizeCreateReport(r));
      // Pages it made earlier that are not fashion nor a collectible go back to draft (./retireOffSite.ts).
      if (createMissingMode() === "live") {
        const [{ retireOffSitePages }, { realRetireShop }] = await Promise.all([import("./retireOffSite"), import("./shopifyWriter")]);
        const rr = await retireOffSitePages({ q, shop: realRetireShop(), live: true });
        if (rr.refused) console.error("[warehouse-site-scope] REFUSED", rr.refused);
        else if (rr.drafted) console.info("[warehouse-site-scope] back to draft", { drafted: rr.drafted, pages: rr.offSite.map((p) => `${p.title} (${p.why})`).slice(0, 10) });
      }
    } catch (err) {
      console.error("[warehouse-shopify-create] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      createRunning = false;
    }
  })();
}

/**
 * 48 h flags left from the old stock (./stale48h.ts): every 6 hours, a quarter of an hour after start. Live with the
 * Shopify mirror; a refused or failed sweep says so and waits for the next one.
 */
const STALE_48H_EVERY_MS = 6 * 3_600_000;
let stale48hRunning = false;
let stale48hLastAt = Date.now() - STALE_48H_EVERY_MS + 15 * 60_000;
function stale48hTick(): void {
  if (stale48hRunning || Date.now() - stale48hLastAt < STALE_48H_EVERY_MS) return;
  stale48hRunning = true;
  stale48hLastAt = Date.now();
  void (async () => {
    try {
      const [{ sweepStale48h }, { realStale48hShop }] = await Promise.all([import("./stale48h"), import("./shopifyWriter")]);
      const r = await sweepStale48h({ q, shop: realStale48hShop(), live: warehouseShopifyMirrorMode() === "live" });
      const line = { mode: r.mode, products: r.products, cleared: r.cleared, added: r.added, applied: r.applied, ...(r.refused ? { refused: r.refused } : {}), ...(r.errors.length ? { errors: r.errors.slice(0, 3) } : {}) };
      if (r.refused) console.error("[warehouse-48h-sweep] REFUSED", line);
      else console.info("[warehouse-48h-sweep] pass", line);
      // Then the shelf pairs to the top of the express collection (./pin48hFirst.ts), same live switch.
      const [{ pin48hFirst }, { realPin48hShop }] = await Promise.all([import("./pin48hFirst"), import("./shopifyWriter")]);
      for (const p of await pin48hFirst({ q, shop: realPin48hShop(), live: warehouseShopifyMirrorMode() === "live" })) {
        console.info("[warehouse-48h-first]", { mode: warehouseShopifyMirrorMode(), ...p });
      }
    } catch (err) {
      console.error("[warehouse-48h-sweep] failed", err instanceof Error ? err.message : String(err));
    } finally {
      stale48hRunning = false;
    }
  })();
}

/** What Galaxus is told, read back against the shelf every hour (./galaxusReadBack.ts). « live » only. */
let galaxusReadBackAt = 0;
let galaxusRepaired: ReadonlySet<string> = new Set();
async function galaxusReadBackTick(origin: string, push: MirrorPush): Promise<void> {
  if (Date.now() - galaxusReadBackAt < READ_BACK_EVERY_MS) return;
  galaxusReadBackAt = Date.now();
  try {
    const { readBackGalaxus } = await import("./galaxusReadBack");
    const { repaired, ...r } = await readBackGalaxus({
      q,
      exec,
      before: galaxusRepaired,
      push: async (providerKeys) => void (await push({ providerKeys, offerChanged: true })),
      pushFile: async () => {
        const { startFeedPushAsync } = await import("@/galaxus/ops/feedPipelineCore");
        await startFeedPushAsync({ origin, scope: "stock", triggerSource: "inventory-sync" });
      },
    });
    galaxusRepaired = repaired;
    if (r.stillWrong.length) console.error("[warehouse-galaxus-read-back] still wrong after a repair", r);
    else console.info("[warehouse-galaxus-read-back] pass", r);
  } catch (err) {
    console.error("[warehouse-galaxus-read-back] failed", err instanceof Error ? err.message : String(err));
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
        // A refusal used to be a line in a log: every pass refused again, the channels kept the old quantities and
        // nobody knew. Said once a day on the phone, in plain words.
        const n = r.refused.match(/from (\d+) to (\d+)/);
        const { notifyNtfy } = await import("@/lib/notify/ntfy");
        await notifyNtfy({
          title: "Stock entrepôt : envoi aux canaux arrêté",
          message: `Les paires en vente passeraient de ${n?.[1] ?? "?"} à ${n?.[2] ?? "?"} d'un coup : rien n'est envoyé à Galaxus, Decathlon et au site tant que ce n'est pas confirmé. Les quantités affichées restent les anciennes.`,
          priority: "high",
          dedupeKey: "warehouse-mirror-refused",
        }).catch(() => false);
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
      if (warehouseGalaxusMirrorMode() === "live") await channelSwitches(origin);
      await shopifyLeg();
      if (warehouseGalaxusMirrorMode() === "live") await galaxusReadBackTick(origin, push);
    } finally {
      // Pages for the barcodes Shopify lacks: in the background, the stock passes never wait for it.
      if (warehouseShopifyMirrorMode() === "live") createMissingTick();
      if (warehouseShopifyMirrorMode() !== "off") stale48hTick();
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
