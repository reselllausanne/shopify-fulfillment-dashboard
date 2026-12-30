import { bussignyWarehouseLocationId } from "@/galaxus/warehouse/delivery48h";
import { loadPhysicalMirrorStockByGtin, type PhysicalStockMap, type PhysicalStockRow } from "@/shopify/inventory/physicalAvailability";
import { isWarehouseGalaxusMirrorLive, mirror48hEnabled, mirrorCombineMode, mirrorMaxAgeMs, type CombineMode } from "./config";
import type { Query } from "./load";
import { gtinKey } from "./plan";

/**
 * What the Galaxus stock and price exports read as "pairs on hand in our warehouse".
 *
 * Switch off or « shadow »: exactly the Shopify location copy, as before (loadPhysicalMirrorStockByGtin).
 * Switch « live » with WAREHOUSE_GALAXUS_MIRROR_COMBINE=replace (the default): the warehouse module is the only
 * source of pairs on hand (Théo, 2026-12-23: « ce qui est en warehouse c'est juste, le reste c'est faux »). A barcode
 * gets exactly the warehouse count, marked for the 2-day route; every other Shopify location (Antica, COLD BIEN,
 * the Lab, a stale copy row) and every barcode the warehouse does not hold count for nothing.
 * « max » / « add » keep the older blend with the Shopify copy.
 *
 * The overlay only says what the warehouse has. Whether our pair is published is decided per barcode in the two
 * routes (feedRules.physicalAfterElection, decided 2026-12-10): the cheapest in-stock offer wins, ours on ties.
 * The elected offer (partner NER, StockX dropship) keeps its own price, stock and route when it is in stock and
 * strictly cheaper than our pair; for that the row keeps the Shopify copy it replaced (`withoutWarehouse`).
 *
 * Fail-safe: table absent, unreadable, or not refreshed by the worker for WAREHOUSE_GALAXUS_MIRROR_MAX_AGE_MIN
 * → the Shopify copy alone, and a warning.
 */

export type WarehouseStockEntry = { qty: number; onHand: number; priceChf: number | null };

/**
 * Pure: what the feed counts as pairs on hand. « replace »: the warehouse counts alone. « max » / « add »: laid over
 * the Shopify location copy, barcodes the warehouse does not know untouched.
 */
export function overlayWarehouseStock(
  base: PhysicalStockMap,
  requestedGtins: string[],
  entries: Map<string, WarehouseStockEntry>,
  opts: { combine: CombineMode; route48h: boolean; bussignyLocationId?: string }
): PhysicalStockMap {
  const onlyWarehouse = opts.combine === "replace";
  const out: PhysicalStockMap = onlyWarehouse ? new Map() : new Map(base);
  for (const gtin of new Set(requestedGtins)) {
    const entry = entries.get(gtinKey(gtin));
    if (!entry) continue;
    if (onlyWarehouse) {
      const ours = Math.max(0, Math.floor(Number(entry.qty) || 0));
      if (ours <= 0) continue;
      out.set(gtin, {
        qty: ours,
        bussignyQty: ours,
        preferredLocationId: opts.bussignyLocationId ?? base.get(gtin)?.preferredLocationId ?? null,
        preferredLocationName: "Warehouse Bussigny",
        warehouseQty: ours,
        route48h: opts.route48h,
        warehousePriceChf: entry.priceChf,
        withoutWarehouse: null,
      });
      continue;
    }
    const row = base.get(gtin);
    const shopBussigny = Math.max(0, Math.floor(Number(row?.bussignyQty ?? 0)));
    const shopElsewhere = Math.max(0, Math.floor(Number(row?.qty ?? 0)) - shopBussigny);
    const ours = Math.max(0, Math.floor(Number(entry.qty) || 0));
    const here = opts.combine === "add" ? shopBussigny + ours : opts.combine === "max" ? Math.max(shopBussigny, ours) : ours;
    const total = shopElsewhere + here;
    if (total <= 0) {
      out.delete(gtin);
      continue;
    }
    const next: PhysicalStockRow = {
      qty: total,
      bussignyQty: here,
      preferredLocationId: here > 0 ? (opts.bussignyLocationId ?? row?.preferredLocationId ?? null) : (row?.preferredLocationId ?? null),
      preferredLocationName: here > 0 ? "Warehouse Bussigny" : (row?.preferredLocationName ?? null),
      warehouseQty: ours,
      route48h: opts.route48h && ours > 0,
      warehousePriceChf: ours > 0 ? entry.priceChf : null,
      withoutWarehouse: row ?? null,
    };
    out.set(gtin, next);
  }
  return out;
}

let lastWarnAt = 0;
function warn(message: string, detail?: unknown): void {
  if (Date.now() - lastWarnAt < 60_000) return;
  lastWarnAt = Date.now();
  console.warn(`[warehouse-channel-stock] feed overlay off: ${message}`, detail ?? "");
}

/** Null when the table must not be trusted (absent, never filled, or the worker stopped refreshing it). */
export async function readWarehouseEntries(q: Query, gtins: string[], maxAgeMs: number): Promise<Map<string, WarehouseStockEntry> | null> {
  const beat = await q<{ age: number | null }>(
    `SELECT EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "lastOkAt"))::float8 AS age FROM "WarehouseChannelStockMeta" WHERE "id" = 'default'`
  );
  const age = beat[0]?.age;
  if (age == null || !Number.isFinite(Number(age)) || Number(age) * 1000 > maxAgeMs) {
    warn("the worker has not refreshed the table recently", { ageSeconds: age ?? null });
    return null;
  }
  const keys = [...new Set(gtins.map(gtinKey).filter(Boolean))];
  const select = `SELECT "gtinKey", "qty", "onHand", "priceChf"::float8 AS "priceChf" FROM "WarehouseChannelStock"`;
  // A patch asks for a handful of barcodes; a full export asks for the whole catalogue: read the (small) table once.
  const rows = keys.length <= 2000 ? await q<any>(`${select} WHERE "gtinKey" = ANY($1::text[])`, [keys]) : await q<any>(select);
  const out = new Map<string, WarehouseStockEntry>();
  for (const r of rows) {
    out.set(String(r.gtinKey), { qty: Number(r.qty) || 0, onHand: Number(r.onHand) || 0, priceChf: r.priceChf == null ? null : Number(r.priceChf) });
  }
  return out;
}

const appQuery: Query = async (sql, params = []) => {
  const { prisma } = await import("@/app/lib/prisma");
  return prisma.$queryRawUnsafe(sql, ...params);
};

/** Drop-in for loadPhysicalMirrorStockByGtin in the Galaxus stock and price exports. */
export async function loadGalaxusPhysicalStockByGtin(gtins: string[]): Promise<PhysicalStockMap> {
  const base = await loadPhysicalMirrorStockByGtin(gtins);
  if (!isWarehouseGalaxusMirrorLive() || gtins.length === 0) return base;
  try {
    const entries = await readWarehouseEntries(appQuery, gtins, mirrorMaxAgeMs());
    // Only an untrusted table falls back to the Shopify copy. A trusted table that holds none of the barcodes asked
    // (a small page of an export) is an answer: in « replace » mode those barcodes have no pair on hand. The fallback
    // gave them the Shopify copy of every location instead, which the full export never does.
    if (!entries) return base;
    return overlayWarehouseStock(base, gtins, entries, {
      combine: mirrorCombineMode(),
      route48h: mirror48hEnabled(),
      bussignyLocationId: bussignyWarehouseLocationId(),
    });
  } catch (err) {
    warn("table unreadable", err instanceof Error ? err.message : String(err));
    return base;
  }
}
