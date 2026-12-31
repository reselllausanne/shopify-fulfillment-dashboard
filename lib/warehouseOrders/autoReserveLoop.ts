import { prisma } from "@/app/lib/prisma";
import { autoReserveOpenLines } from "@/lib/warehouse/autoReserve";
import { isSalesLinkEnabled } from "@/lib/warehouse/config";
import { getWarehouseDb } from "@/lib/warehouse/db";
import { setSaleLineSource, syncSaleLines } from "@/lib/warehouse/saleLines";
import { setCatalogPriceSource } from "@/lib/warehouse/sales";
import { warehouseCatalogPriceSource } from "@/lib/warehouseCatalogPrices";
import { channelSaleLineSource } from "./source";
import { linkTwinBarcodes } from "./twinBarcodes";

/**
 * From inside the background worker (scripts/workers/opsBackgroundWorker.ts), every 2 minutes: the order lines served
 * from the stock are read (same source as the packing desk), and each new one gets its pair reserved by the base rules,
 * so the sale belongs to its seller at once (lib/warehouse/autoReserve.ts, rule of 2026-12-25). Before, the lines were
 * only read when someone opened the sales board, and the pair was named at packing.
 *
 *   on when WAREHOUSE_SALES_LINK_ENABLED is on      WAREHOUSE_AUTO_RESERVE=0 stops it
 */
export function startWarehouseAutoReserveLoop(): void {
  if (["0", "false", "off", "no"].includes(String(process.env.WAREHOUSE_AUTO_RESERVE ?? "").trim().toLowerCase())) {
    console.info("[warehouse-auto-reserve] off (WAREHOUSE_AUTO_RESERVE=0)");
    return;
  }
  if (!isSalesLinkEnabled()) {
    console.info("[warehouse-auto-reserve] off (WAREHOUSE_SALES_LINK_ENABLED is off)");
    return;
  }
  // Same plugs as the staff API (app/api/warehouse/[...path]/route.ts): this process never loads that route.
  setSaleLineSource(channelSaleLineSource);
  setCatalogPriceSource(warehouseCatalogPriceSource);

  const tickMs = 2 * 60_000;
  let running = false;
  let passes = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const db = await getWarehouseDb();
      // Every 10 minutes, before the reservations: an order may wait for a pair whose box carries its other barcode.
      if (passes++ % 5 === 0) {
        const { linked } = await linkTwinBarcodes(prisma);
        if (linked) console.info("[warehouse-auto-reserve] second barcodes linked", linked);
      }
      // The database's clock: "lastSeenAt" is written with its now(), not this machine's.
      const seenSince = (await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`)[0].now;
      const sync = await syncSaleLines(db);
      const r = await autoReserveOpenLines(db, { seenSince });
      if (r.reserved || r.released || r.problems.length || sync.closed || sync.shipped) {
        console.info("[warehouse-auto-reserve] pass", { listed: sync.listed, closed: sync.closed, shipped: sync.shipped, reserved: r.reserved, released: r.released, problems: r.problems.length });
      }
      for (const p of r.problems.slice(0, 5)) console.warn("[warehouse-auto-reserve] not reserved", p.channel, p.orderRef, p.message);
    } catch (err) {
      console.error("[warehouse-auto-reserve] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };
  setTimeout(() => void tick(), 45_000);
  setInterval(() => void tick(), tickMs);
}
