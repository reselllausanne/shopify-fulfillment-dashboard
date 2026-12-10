import { prisma } from "@/app/lib/prisma";
import { loadWarehouseOwnedGtinKeys } from "@/lib/warehouseChannelStock/owned";

/** Digits only, leading zeros stripped. */
export function normStockGtin(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** Aubonne Nike-store scan. OOS and blank are not stock. LOW / MEDIUM / HIGH are. */
export function aubonneLevelInStock(level: string | null | undefined): boolean {
  const t = String(level ?? "").trim().toUpperCase();
  return t !== "" && t !== "OOS";
}

export type OwnedStockIndex = {
  gtins: Set<string>;
  skus: Set<string>;
};

export function ownedStockBlocks(
  index: OwnedStockIndex,
  line: { gtin?: string | null; sku?: string | null }
): boolean {
  const gtin = normStockGtin(line.gtin);
  if (gtin && index.gtins.has(gtin)) return true;
  const sku = String(line.sku ?? "").trim().toLowerCase();
  return Boolean(sku) && index.skus.has(sku);
}

function addRow(index: OwnedStockIndex, gtin: string | null | undefined, sku: string | null | undefined) {
  const g = normStockGtin(gtin);
  if (g) index.gtins.add(g);
  const s = String(sku ?? "").trim().toLowerCase();
  if (s) index.skus.add(s);
}

/**
 * Real owned stock, read each queue build. Not the frozen fixed-price title list.
 * Warehouse mirror (Bussigny / Antica / COLD BIEN), LocalStockLot, Aubonne store (not OOS),
 * and the warehouse module's sellable pairs (WarehouseChannelStock, switch « live » only).
 */
let ownedCache: { at: number; index: OwnedStockIndex } | null = null;
const OWNED_CACHE_MS = 60_000;

export async function loadOwnedStockIndex(): Promise<OwnedStockIndex> {
  if (ownedCache && Date.now() - ownedCache.at < OWNED_CACHE_MS) return ownedCache.index;
  const index: OwnedStockIndex = { gtins: new Set(), skus: new Set() };
  const [phys, lots, aubonne] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ gtin: string | null; sku: string | null }>>(
      `SELECT gtin, sku FROM "ShopifyVariantLocationStock"
       WHERE "sourceType" = 'physical' AND available > 0`
    ),
    prisma.$queryRawUnsafe<Array<{ gtin: string | null; sku: string | null }>>(
      `SELECT gtin, sku FROM "LocalStockLot"
       WHERE status = 'OPEN' AND "qtyAvailable" > 0`
    ),
    prisma.$queryRawUnsafe<Array<{ gtin: string | null }>>(
      `SELECT gtin FROM "AubonneStoreStock"
       WHERE upper(btrim(COALESCE(level, ''))) <> 'OOS'
         AND btrim(COALESCE(level, '')) <> ''`
    ),
  ]);
  for (const row of phys) addRow(index, row.gtin, row.sku);
  for (const row of lots) addRow(index, row.gtin, row.sku);
  for (const row of aubonne) addRow(index, row.gtin, null);
  // Pairs labelled in the warehouse module: owned too, once WAREHOUSE_GALAXUS_MIRROR is « live » (empty otherwise).
  for (const key of await loadWarehouseOwnedGtinKeys()) addRow(index, key, null);
  ownedCache = { at: Date.now(), index };
  return index;
}
