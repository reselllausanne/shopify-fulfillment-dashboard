/**
 * JMoney / Money Kickz stop (decision 2026-12-09). One-time.
 *
 *  1. Release every `jmoney-kicks*` manual lock (buildLiquidationReleaseData +
 *     STX reingest) → automatic StockX price/stock.
 *  2. Set every Shopify inventory level at the Money Kickz location to 0
 *     (inventorySetQuantities, 250 per call, compare-and-set, paced).
 *  3. Converge each released GTIN on Shopify (price_locked off, site price),
 *     then queue Galaxus stock + price pushes.
 *
 * Prints counts before and after. Dry-run by default (reads only).
 *
 *   docker compose exec -T web npx tsx scripts/release-jmoney-locks.ts          # dry-run
 *   docker compose exec -T web npx tsx scripts/release-jmoney-locks.ts --live
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { moneyKickzLocationId } from "@/shopify/inventory/locationConfig";
import {
  buildMoneyKickzZeroBatches,
  listMoneyKickzLevels,
  loadJmoneyLocks,
  releaseJmoneyLocks,
  summarizeJmoneyLocks,
  summarizeMoneyKickzLevels,
  zeroMoneyKickzLevels,
} from "@/shopify/inventory/jmoneyStop";

async function main() {
  const live = process.argv.includes("--live");
  const locationId = moneyKickzLocationId();
  console.info(`[jmoney-stop] mode=${live ? "LIVE" : "dry-run"} location=${locationId}`);

  const locks = await loadJmoneyLocks();
  console.info("[jmoney-stop] before DB", JSON.stringify(summarizeJmoneyLocks(locks)));

  let levels: Awaited<ReturnType<typeof listMoneyKickzLevels>> | null = null;
  try {
    levels = await listMoneyKickzLevels(locationId);
    console.info(
      "[jmoney-stop] before Shopify",
      JSON.stringify({ location: levels.locationName, ...summarizeMoneyKickzLevels(levels.levels) })
    );
  } catch (err: any) {
    console.error(`[jmoney-stop] Shopify read failed: ${err?.message ?? err}`);
    if (live) {
      process.exitCode = 1;
      return;
    }
  }
  const batches = levels ? buildMoneyKickzZeroBatches(levels.levels) : [];
  console.info(`[jmoney-stop] Shopify levels to zero: ${batches.flat().length} in ${batches.length} call(s)`);

  if (!live) {
    for (const r of locks.slice(0, 20)) {
      console.info(
        `  would release ${r.supplierVariantId} gtin=${r.gtin ?? "-"} note="${r.manualNote}" manual=${r.manualPrice ?? "-"} manualStock=${r.manualStock ?? "-"} stock=${r.stock ?? "-"}`
      );
    }
    if (locks.length > 20) console.info(`  … ${locks.length - 20} more`);
    console.info("[jmoney-stop] dry-run: nothing written. Re-run with --live.");
    return;
  }

  const release = await releaseJmoneyLocks(locks, { dryRun: false });
  console.info(
    "[jmoney-stop] released",
    JSON.stringify({ released: release.released, restoreFailed: release.restoreFailed.length })
  );
  for (const f of release.restoreFailed) console.warn(`  STX restore failed ${f.supplierVariantId}: ${f.error}`);

  const zero = await zeroMoneyKickzLevels(batches, { locationId });
  console.info("[jmoney-stop] Shopify zeroed", JSON.stringify({ zeroed: zero.zeroed, failedBatches: zero.failed.length }));
  for (const f of zero.failed) console.warn(`  batch ${f.batch} failed: ${f.error}`);

  // Lazy imports: only the live path touches Shopify prices and the feed queue.
  const { convergeVariant } = await import("@/shopify/inventory/convergence");
  for (const gtin of release.gtins) {
    try {
      const res = await convergeVariant(gtin, { afterWebSale: true });
      console.info(`  converge ${gtin} desired=${res.desired} changes=${res.changes.join(" | ") || "-"}`);
    } catch (err: any) {
      console.error(`  converge ${gtin} failed: ${err?.message ?? err}`);
    }
  }

  const after = await loadJmoneyLocks();
  console.info("[jmoney-stop] after DB", JSON.stringify(summarizeJmoneyLocks(after)));
  try {
    const afterLevels = await listMoneyKickzLevels(locationId);
    console.info("[jmoney-stop] after Shopify", JSON.stringify(summarizeMoneyKickzLevels(afterLevels.levels)));
  } catch (err: any) {
    console.error(`[jmoney-stop] Shopify re-read failed: ${err?.message ?? err}`);
  }

  const { resolveAppOriginForPartnerJobs } = await import("@/app/lib/partnerJobOrigin");
  const { startFeedPushAsync } = await import("@/galaxus/ops/feedPipelineCore");
  const origin = resolveAppOriginForPartnerJobs(null) ?? "http://127.0.0.1:3000";
  const stockPush = await startFeedPushAsync({ origin, scope: "stock", triggerSource: "manual-pricing" });
  const pricePush = await startFeedPushAsync({ origin, scope: "price", triggerSource: "manual-pricing" });
  console.info("[jmoney-stop] feed push", JSON.stringify({ stockPush, pricePush }));
}

main()
  .catch((error) => {
    console.error("[jmoney-stop] fatal", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
