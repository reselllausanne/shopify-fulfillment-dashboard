import { syncStockxInboundPackagesFromStockxApi } from "@/app/lib/stockxInboundSyncFromApi";

/**
 * Keeps the list of StockX parcels on their way to us up to date, from inside the background worker.
 *
 * Until October 2026 a cron on the server called the same sync over HTTP; that cron stopped and nothing
 * noticed (last parcel recorded on 24.10.2026). Running it here needs no cron, no HTTP and no key: the
 * worker already has the database and the StockX account tokens.
 *
 *   STOCKX_INBOUND_SYNC=0                 switch it off
 *   STOCKX_INBOUND_SYNC_INTERVAL_MS       default 30 min (never under 5 min)
 *   STOCKX_INBOUND_SYNC_INITIAL_DELAY_MS  default 2 min
 */
export function startInboundParcelsLoop(): void {
  if (process.env.STOCKX_INBOUND_SYNC === "0") {
    console.info("[inbound-parcels] disabled (STOCKX_INBOUND_SYNC=0)");
    return;
  }
  const intervalMs = Math.max(Number(process.env.STOCKX_INBOUND_SYNC_INTERVAL_MS ?? 30 * 60_000) || 0, 5 * 60_000);
  const initialDelayMs = Math.max(Number(process.env.STOCKX_INBOUND_SYNC_INITIAL_DELAY_MS ?? 2 * 60_000) || 0, 0);
  const tick = async () => {
    const started = Date.now();
    try {
      const r = await syncStockxInboundPackagesFromStockxApi({ limitPerAccount: 100, maxPages: 4, concurrency: 2 });
      console.info("[inbound-parcels] synced", { ...summary(r), ms: Date.now() - started });
    } catch (err) {
      console.error("[inbound-parcels] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), intervalMs).unref?.();
    }
  };
  console.info("[inbound-parcels] loop start", { intervalMs, initialDelayMs });
  setTimeout(() => void tick(), initialDelayMs).unref?.();
}

/** The counters worth a log line, whatever shape the sync returns. */
function summary(r: unknown): Record<string, unknown> {
  if (!r || typeof r !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
    if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}
