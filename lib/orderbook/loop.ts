import { prisma } from "@/app/lib/prisma";
import { touch } from "@/lib/alerts/heartbeat";
import { bookTablesExist } from "./book";
import { notifyRestock } from "./restock";
import { syncOrderBook } from "./sync";

/**
 * Keeps the order book written from inside the background worker, so that the shipping screen reads a book
 * that is at most a couple of minutes old without asking any channel itself.
 *
 *   ORDERBOOK_SYNC=1                       switch it on (off by default: nothing starts on deploy)
 *   ORDERBOOK_SYNC_INTERVAL_MS             default 2 min (never under 1 min)
 *   ORDERBOOK_SHOPIFY_MIN_INTERVAL_MS      the shop is asked at most this often (default 5 min)
 *   ORDERBOOK_RESTOCK_NTFY=1               push the restock notice (articles sold beyond the stock), off by default
 *
 * Without the tables (migration not run yet) it says so and tries again every 10 minutes.
 */
export function startOrderBookLoop(): void {
  if (process.env.ORDERBOOK_SYNC !== "1") {
    console.info("[orderbook] off (set ORDERBOOK_SYNC=1 to run)");
    return;
  }
  const intervalMs = Math.max(Number(process.env.ORDERBOOK_SYNC_INTERVAL_MS ?? 2 * 60_000) || 0, 60_000);
  const tick = async () => {
    let next = intervalMs;
    try {
      if (!(await bookTablesExist(prisma))) {
        console.warn("[orderbook] tables absent: run the orderbook migration; retry in 10 min");
        next = 10 * 60_000;
      } else {
        const r = await syncOrderBook();
        console.info("[orderbook] synced", { ms: r.ms, ...Object.fromEntries(Object.entries(r.channels).map(([k, v]) => [k, v.ok ? `${v.created}+/${v.updated}~/${v.closed}x` : `error: ${v.error}`])) });
        await notifyRestock(prisma);
        touch("orderbook", { channels: r.channels });
      }
    } catch (err) {
      console.error("[orderbook] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), next).unref?.();
    }
  };
  console.info("[orderbook] loop start", { intervalMs });
  setTimeout(() => void tick(), 30_000).unref?.();
}
