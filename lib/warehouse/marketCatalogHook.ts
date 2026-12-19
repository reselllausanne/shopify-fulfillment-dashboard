import type { WarehouseDb } from "./db";
import { conflict } from "./errors";

/**
 * « Sur Galaxus » (read only): where each barcode on the shelf stands on the marketplace, computed outside the
 * warehouse module (lib/warehouseCatalog reads the feed tables). Plugged in from app/api/warehouse/[...path]/route.ts.
 */
type ReportSource = (db: WarehouseDb) => Promise<unknown>;

let source: ReportSource | null = null;

export function setMarketCatalogReport(s: ReportSource | null): void {
  source = s;
}

export function marketCatalogReport(db: WarehouseDb): Promise<unknown> {
  if (!source) throw conflict("NOT_FOUND", "Le suivi marketplace n'est pas branché sur ce serveur.");
  return source(db);
}
