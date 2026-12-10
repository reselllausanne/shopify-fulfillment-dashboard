import { prisma } from "@/app/lib/prisma";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import type { CatalogPriceSource } from "@/lib/warehouse/sales";
import { loadCatalogPrices } from "@/lib/warehouseChannelStock/catalogPrice";
import type { Query } from "@/lib/warehouseChannelStock/load";
import { marketQuery } from "@/lib/warehouseMarketSource";

/**
 * The catalogue price our own pairs without a validated price sell at, for the sale side (shipping board, pair
 * reservation, TV): the same number the channel mirror ranks on (lib/warehouseChannelStock/catalogPrice.ts, the final
 * price the Galaxus price file publishes for the elected offer), read READ ONLY. The warehouse module reads nothing
 * of the catalogue itself; this reader is handed to it (see app/api/warehouse/[...path]/route.ts).
 *
 * One batch of barcodes = one indexed read (no per-pair call). Answers are kept for a minute so the shipping board,
 * which asks at every refresh, does not hammer the catalogue; a barcode with no elected offer is kept as « unknown »
 * for the same minute.
 *
 * Same rule as the market offers (lib/warehouseMarketSource.ts): a warehouse on its own database (local live test)
 * reads the main one through WAREHOUSE_MARKET_DATABASE_URL, read only; unset (production) = the application's own
 * connection.
 */

const TTL_MS = 60_000;
const MAX_ENTRIES = 20_000;

const defaultQuery: Query = <T>(sql: string, params: unknown[] = []) => {
  const market = marketQuery();
  return (market ? market<T>(sql, params) : prisma.$queryRawUnsafe<T[]>(sql, ...params)) as Promise<T[]>;
};

export function createCatalogPriceSource(read: Query = defaultQuery, now: () => number = Date.now): CatalogPriceSource {
  const cache = new Map<string, { price: number | null; at: number }>();
  return async (gtins) => {
    const t = now();
    const out = new Map<string, number>();
    const missing = new Map<string, string>();
    for (const g of gtins) {
      const k = gtinKey(g);
      if (!k || missing.has(k) || out.has(k)) continue;
      const hit = cache.get(k);
      if (hit && t - hit.at < TTL_MS) {
        if (hit.price != null) out.set(k, hit.price);
      } else {
        missing.set(k, g);
      }
    }
    if (missing.size) {
      // A failing read rejects: the caller decides (the reservation refuses, a screen shows « unknown »). Nothing is cached.
      const fresh = await loadCatalogPrices(read, missing.values());
      if (cache.size + missing.size > MAX_ENTRIES) cache.clear();
      for (const k of missing.keys()) {
        const price = fresh.get(k) ?? null;
        cache.set(k, { price, at: t });
        if (price != null) out.set(k, price);
      }
    }
    return out;
  };
}

export const warehouseCatalogPriceSource: CatalogPriceSource = createCatalogPriceSource();
