import os from "os";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { rebuildFeedSnapshotFromExports } from "@/galaxus/exports/feedSnapshot";
import { rebuildMasterSpecsSnapshot } from "@/galaxus/exports/masterSpecsSnapshot";
import { MASTER_SPECS_REBUILD_JOB_NAME } from "@/galaxus/exports/masterSpecsSnapshotAsync";
import { resolveImageSyncSupplierKeys, runImageSync } from "@/galaxus/jobs/imageSync";
import { runStockPriceSync } from "@/galaxus/jobs/stockSync";
import { runStxHotSellersRefresh } from "@/galaxus/jobs/stxHotSellersRefresh";
import { runStxPriceStockRefresh, runStxSync } from "@/galaxus/jobs/stxSync";
import { claimJob, completeJob, failJob } from "@/galaxus/jobs/queue";
import { runOpsJob } from "@/galaxus/ops/jobRunner";
import { startStxSnapshotReconcileLoop } from "@/galaxus/ops/stxSnapshotReconcile";
import { startInboundParcelsLoop } from "@/lib/inboundParcels/loop";
import { startOrderBookLoop } from "@/lib/orderbook/loop";
import { startMailTrackingLoop } from "@/lib/orderbook/mailTracking";
import { startStockxSyncLoop } from "@/lib/orderbook/stockxSync";
import { startWarehouseChannelStockLoop } from "@/lib/warehouseChannelStock/loop";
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
  startMailTrackingLoop();
  startStockxSyncLoop();
  // Off unless WAREHOUSE_GALAXUS_MIRROR is set (shadow | live): shelves → WarehouseChannelStock → Galaxus feed.
  startWarehouseChannelStockLoop(defaultOrigin);

  for (;;) {
    let claimed = false;
    for (const jobType of jobTypes) {
      const job = await claimJob(jobType, workerId, { groupLimit: 1 });
      if (!job) continue;
      claimed = true;
      console.info("[ops-background-worker] claimed", { jobType, jobId: job.id });
      try {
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
      }
    }
    if (!claimed) await sleep(pollMs);
  }
}

run().catch((err) => {
  console.error("[ops-background-worker] fatal", err);
  process.exit(1);
});
