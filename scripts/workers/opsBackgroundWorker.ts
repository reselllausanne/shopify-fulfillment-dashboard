import os from "os";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { rebuildFeedSnapshotFromExports } from "@/galaxus/exports/feedSnapshot";
import { rebuildMasterSpecsSnapshot } from "@/galaxus/exports/masterSpecsSnapshot";
import { MASTER_SPECS_REBUILD_JOB_NAME } from "@/galaxus/exports/masterSpecsSnapshotAsync";
import { startMissingPhotosLoop } from "@/galaxus/images/missingPhotos";
import { resolveImageSyncSupplierKeys, runImageSync } from "@/galaxus/jobs/imageSync";
import { runStockPriceSync } from "@/galaxus/jobs/stockSync";
import { runStxHotSellersRefresh } from "@/galaxus/jobs/stxHotSellersRefresh";
import { runStxPriceStockRefresh, runStxSync } from "@/galaxus/jobs/stxSync";
import { claimJob, completeJob, failJob, touchJob } from "@/galaxus/jobs/queue";
import { runOpsJob } from "@/galaxus/ops/jobRunner";
import { startStxSnapshotReconcileLoop } from "@/galaxus/ops/stxSnapshotReconcile";
import { startDecathlonLoop } from "@/decathlon/stock/loop";
import { startAlertsLoop } from "@/lib/alerts/loop";
import { startInboundParcelsLoop } from "@/lib/inboundParcels/loop";
import { startLostParcelLoop } from "@/lib/lostParcel/loop";
import { startOutboundTrackingLoop } from "@/lib/outboundTracking/loop";
import { startSavGorgiasLoop } from "@/lib/sav/gorgiasSyncLoop";
import { startUnbuyableRefundLoop } from "@/lib/unbuyableRefund/loop";
import { startElsewhereFillLoop } from "@/lib/orderbook/elsewhereFill";
import { startBuyerAliveWatchLoop } from "@/lib/stockxBuyer/aliveWatch";
import { startHeldNtfyLoop } from "@/lib/notify/ntfy";
import { startPriceGuardLoop } from "@/lib/priceGuard/watch";
import { startTroubleWatchLoop } from "@/lib/stockxBuyer/troubleWatch";
import { startGoatOrderAlertLoop } from "@/lib/orderbook/goatOrderAlert";
import { startShopOrderAlertLoop } from "@/lib/orderbook/shopOrderAlert";
import { startExchangeLoop } from "@/lib/sav/exchangeLoop";
import { startSavWeeklyLoop } from "@/lib/sav/weekly";
import { startOrderBookLoop } from "@/lib/orderbook/loop";
import { startGoatBuyerLoop } from "@/lib/goat/buyer";
import { startGoatFollowLoop } from "@/lib/goat/follow";
import { startLuxeLoop } from "@/luxe/loop";
import { startGalaxusPortalLoop } from "@/lib/galaxus/portalDownload";
import { startPartnerPayoutsLoop } from "@/lib/partnerPayouts/loop";
import { startVintedMonitorLoop } from "@/lib/vintedMonitor/service";
import { startPartnerAutoPricesLoop } from "@/lib/partnerPortal/autoPricesLoop";
import { startMailTrackingLoop } from "@/lib/orderbook/mailTracking";
import { startStockxSyncLoop } from "@/lib/orderbook/stockxSync";
import { startWarehouseChannelStockLoop } from "@/lib/warehouseChannelStock/loop";
import { startWarehouseAutoReserveLoop } from "@/lib/warehouseOrders/autoReserveLoop";
import { startShopifyCategorySyncLoop } from "@/shopify/classify/categorySync";
import {
  OPS_GLD_REFRESH_JOB,
  OPS_IMAGE_SYNC_JOB,
  OPS_MASTER_SPECS_SNAPSHOT_REBUILD_JOB,
  OPS_SNAPSHOT_REBUILD_JOB,
  OPS_STX_HOT_REFRESH_JOB,
  OPS_STX_REFRESH_JOB,
} from "@/galaxus/ops/opsBackgroundJobs";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function run() {
  const workerId = process.env.WORKER_ID || `${os.hostname()}-${process.pid}`;
  const pollMs = Math.max(Number(process.env.WORKER_POLL_MS ?? "3000"), 500);
  // Snapshot rebuilds run 1–4 h. Without a heartbeat the queue's stale reaper
  // (WORKER_STALE_MS, 15 min) marks the RUNNING row FAILED mid-job ("stale lock released
  // with no attempts left"), so a second rebuild can be enqueued on top of the live one.
  const heartbeatMs = Math.max(Number(process.env.WORKER_HEARTBEAT_MS ?? "60000"), 0);
  const jobTypes = [
    OPS_STX_HOT_REFRESH_JOB,
    OPS_STX_REFRESH_JOB,
    OPS_IMAGE_SYNC_JOB,
    OPS_SNAPSHOT_REBUILD_JOB,
    OPS_MASTER_SPECS_SNAPSHOT_REBUILD_JOB,
    OPS_GLD_REFRESH_JOB,
  ];
  const defaultOrigin =
    resolveAppOriginForPartnerJobs(process.env.GALAXUS_FEED_WORKER_ORIGIN ?? null) ??
    "http://127.0.0.1:3000";

  console.info(`[ops-background-worker] start ${workerId} poll=${pollMs}ms`);
  startStxSnapshotReconcileLoop(defaultOrigin);
  startInboundParcelsLoop();
  startOrderBookLoop();
  startGalaxusPortalLoop();
  startGoatFollowLoop();
  // On unless LUXE_WATCH=0: Luxe pieces read at the supplier every 6 h, their orders ring the phone, promo codes kept off them (luxe/loop.ts).
  startLuxeLoop();
  startGoatBuyerLoop();
  startMailTrackingLoop();
  startStockxSyncLoop();
  // Off unless WAREHOUSE_GALAXUS_MIRROR is set (shadow | live): shelves → WarehouseChannelStock → Galaxus feed.
  startWarehouseChannelStockLoop(defaultOrigin);
  // Off unless WAREHOUSE_DECATHLON_MIRROR is set (shadow | live): Decathlon orders, warehouse offers, returns and payout check.
  startDecathlonLoop();
  // On with the sales link unless WAREHOUSE_AUTO_RESERVE=0: every order line served from the stock gets its pair at once,
  // cheapest sellable first, so a depositor's sale is his the moment the order arrives (lib/warehouse/autoReserve.ts).
  startWarehouseAutoReserveLoop();
  // Off unless PARTNER_AUTO_PRICES=1: depositors' automatic prices follow the market every 30 min, not only when they open the portal.
  startPartnerAutoPricesLoop();
  startAlertsLoop();
  // On unless STOCKX_BUYER_ALIVE_WATCH=0: the phone rings when the StockX buyer is off or silent and nobody asked for it.
  startBuyerAliveWatchLoop();
  // On unless SALE_TROUBLE_WATCH=0: a sold pair the buyer will not buy (too expensive, no seller, never tried) rings the phone, once.
  startTroubleWatchLoop();
  // On unless PRICE_GUARD=0: the price stream is alive, and a random sample of what we sell is above today's purchase price.
  startPriceGuardLoop();
  // Phone messages refused by ntfy (daily quota) leave as soon as it takes them again.
  startHeldNtfyLoop();
  // Off unless LOST_PARCEL_SCAN=1: shipped parcels silent at La Poste for 3 business days → SAV task.
  startLostParcelLoop();
  // On when the Swiss Post tracking credentials exist: parcels we sent, followed until delivered or back to us
  // (a parcel coming back → return file + SAV task). OUTBOUND_TRACKING_ENABLED=0 switches it off.
  startOutboundTrackingLoop();
  // Off unless SAV_GORGIAS_TICKETS=1: returns received, stuck parcels and late orders → Gorgias tickets.
  startSavGorgiasLoop();
  // On unless UNBUYABLE_REFUND=off: a cancelled StockX buy with nothing linked again after 5 days is refunded, with a mail and a 10 % code (lib/unbuyableRefund).
  startUnbuyableRefundLoop();
  // On unless ELSEWHERE_FILL=0: pairs StockX cannot supply, looked up on GOAT and in the shops (3 paid searches a
  // pass at most), 08:00–20:00, so « À acheter » shows where else each was found. Never buys (lib/orderbook/elsewhereFill.ts).
  startElsewhereFillLoop();
  // On unless GOAT_ORDER_ALERT=0: an order on a pair sold at a GOAT price rings the phone, once (lib/orderbook/goatOrderAlert.ts).
  startGoatOrderAlertLoop();
  // On unless SHOP_ORDER_ALERT=0: the same for an article of Companys or Tally Weijl (lib/orderbook/shopOrderAlert.ts).
  startShopOrderAlertLoop();
  // Size exchanges: release the ones checked ok, hand the paid ones to the buyer (lib/sav/exchange.ts).
  startExchangeLoop();
  // Monday morning: what the SAV decided alone in the week (lib/sav/weekly.ts). SAV_WEEKLY=off stops it.
  startSavWeeklyLoop();
  // Off unless PARTNER_PAYOUTS=1: shipped sales of depositor pairs → ledger entries (lib/partnerPayouts).
  startPartnerPayoutsLoop();
  // On unless SHOPIFY_CATEGORY_SYNC=0: each night, products whose Shopify category contradicts
  // StockX's own category path (a figurine under "Sneakers") are corrected (shopify/classify).
  startShopifyCategorySyncLoop();
  // On unless MISSING_PHOTOS=0: once a day, StockX products without a photo get GOAT's photo of the same style code.
  startMissingPhotosLoop();
  // On unless VINTED_MONITOR=0: saved Vinted searches of the /vinted page, polled through pckt.sh (idle without a watch).
  startVintedMonitorLoop();

  for (;;) {
    let claimed = false;
    for (const jobType of jobTypes) {
      const job = await claimJob(jobType, workerId, { groupLimit: 1 });
      if (!job) continue;
      claimed = true;
      console.info("[ops-background-worker] claimed", { jobType, jobId: job.id });
      let stopHeartbeat: (() => void) | null = null;
      try {
        if (heartbeatMs > 0) {
          const beat = async () => {
            try {
              await touchJob(job.id, workerId);
            } catch (error: unknown) {
              console.warn("[ops-background-worker] heartbeat failed", {
                jobId: job.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          };
          const interval = setInterval(beat, heartbeatMs);
          stopHeartbeat = () => clearInterval(interval);
        }
        const payload = (job.payloadJson ?? {}) as Record<string, unknown>;
        const origin =
          typeof payload.origin === "string" && payload.origin.trim()
            ? payload.origin.trim()
            : defaultOrigin;
        if (jobType === OPS_STX_HOT_REFRESH_JOB) {
          await runOpsJob("stx-hot-refresh", () => runStxHotSellersRefresh());
        } else if (jobType === OPS_STX_REFRESH_JOB) {
          const mode = payload.stxRefreshMode === "full" ? "full" : "price";
          await runOpsJob("stx-refresh", () =>
            mode === "full" ? runStxSync() : runStxPriceStockRefresh()
          );
        } else if (jobType === OPS_IMAGE_SYNC_JOB) {
          await runOpsJob("image-sync", () =>
            runImageSync({
              full: true,
              limit: 2000,
              concurrency: 8,
              supplierKeys: resolveImageSyncSupplierKeys(),
            })
          );
        } else if (jobType === OPS_GLD_REFRESH_JOB) {
          await runOpsJob("gld-refresh", () => runStockPriceSync());
        } else if (jobType === OPS_MASTER_SPECS_SNAPSHOT_REBUILD_JOB) {
          await runOpsJob(MASTER_SPECS_REBUILD_JOB_NAME, () => rebuildMasterSpecsSnapshot());
        } else {
          await runOpsJob("feed-snapshot-rebuild", () => rebuildFeedSnapshotFromExports(origin));
        }
        await completeJob(job.id, { ok: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[ops-background-worker] failed", { jobType, message });
        await failJob(job.id, message);
      } finally {
        stopHeartbeat?.();
      }
    }
    if (!claimed) await sleep(pollMs);
  }
}

run().catch((err) => {
  console.error("[ops-background-worker] fatal", err);
  process.exit(1);
});
