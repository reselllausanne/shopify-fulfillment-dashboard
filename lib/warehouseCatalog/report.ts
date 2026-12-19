import type { WarehouseDb } from "@/lib/warehouse/db";
import { warehouseGalaxusCatalogMode, type CatalogMode } from "./config";
import type { GalaxusState } from "./plan";

/**
 * Read only, for /warehouse/galaxus: every barcode on the shelf with where it stands on Galaxus and why
 * (WarehouseGalaxusStatus, written by the catalogue pass), plus the pass heartbeat.
 */

export type WarehouseGalaxusLine = {
  gtinKey: string;
  gtin: string;
  name: string;
  owners: string[];
  pairs: number;
  sellableQty: number;
  state: GalaxusState;
  reason: string | null;
  detail: string | null;
  liveKey: string | null;
  whsKey: string | null;
  productSentAt: string | null;
  stateSince: string | null;
  checkedAt: string | null;
  enrichment: { status: string; sources: string | null; lastTriedAt: string | null; error: string | null } | null;
};

export type WarehouseGalaxusReport = {
  available: boolean;
  reason?: string;
  mode: CatalogMode;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  lines: WarehouseGalaxusLine[];
};

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function getWarehouseGalaxusReport(db: WarehouseDb): Promise<WarehouseGalaxusReport> {
  const mode = warehouseGalaxusCatalogMode();
  const exists = await db.$queryRawUnsafe<Array<{ t: string | null }>>(`SELECT to_regclass('"WarehouseGalaxusStatus"')::text AS t`);
  if (!exists[0]?.t) return { available: false, reason: "Table absente : la migration n'est pas encore passée.", mode, lastRunAt: null, lastOkAt: null, lastError: null, lines: [] };

  const [meta, rows] = await Promise.all([
    db.$queryRawUnsafe<any[]>(`SELECT "lastRunAt", "lastOkAt", "lastError" FROM "WarehouseChannelStockMeta" WHERE "id" = 'galaxus-catalog'`),
    db.$queryRawUnsafe<any[]>(`
      SELECT s.*, e."status" AS "eStatus", e."sources" AS "eSources", e."lastTriedAt" AS "eTried", e."error" AS "eError"
      FROM "WarehouseGalaxusStatus" s
      LEFT JOIN "WarehouseCatalogEnrichment" e ON e."gtinKey" = s."gtinKey"
      ORDER BY s."pairs" DESC, s."name"`),
  ]);
  const m = meta[0] ?? {};
  if (!rows.length && !m.lastRunAt) {
    return {
      available: false,
      reason:
        mode === "off"
          ? "Le suivi n'est pas allumé (WAREHOUSE_GALAXUS_CATALOG). Rien n'est calculé."
          : "Le premier passage n'a pas encore eu lieu (toutes les quelques minutes).",
      mode,
      lastRunAt: null,
      lastOkAt: null,
      lastError: null,
      lines: [],
    };
  }
  return {
    available: true,
    mode,
    lastRunAt: iso(m.lastRunAt),
    lastOkAt: iso(m.lastOkAt),
    lastError: m.lastError ?? null,
    lines: rows.map((r) => ({
      gtinKey: String(r.gtinKey),
      gtin: String(r.gtin ?? ""),
      name: String(r.name ?? ""),
      owners: String(r.owners ?? "").split(",").filter(Boolean),
      pairs: Number(r.pairs ?? 0),
      sellableQty: Number(r.sellableQty ?? 0),
      state: r.state as GalaxusState,
      reason: r.reason ?? null,
      detail: r.detail ?? null,
      liveKey: r.liveKey ?? null,
      whsKey: r.whsKey ?? null,
      productSentAt: iso(r.productSentAt),
      stateSince: iso(r.stateSince),
      checkedAt: iso(r.checkedAt),
      enrichment: r.eStatus ? { status: String(r.eStatus), sources: r.eSources ?? null, lastTriedAt: iso(r.eTried), error: r.eError ?? null } : null,
    })),
  };
}
