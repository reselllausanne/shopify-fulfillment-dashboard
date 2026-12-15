/**
 * Partner (NER…) CSV import → Galaxus feed snapshot.
 *
 * The import writes SupplierVariant stock/price in under a minute, but every Galaxus push reads
 * the stock/offer snapshot, which only the nightly rebuild (02:00) refreshes. Until 2026-12-10 a
 * NER file uploaded in the morning therefore reached Galaxus the next day at best (the 05.12 file
 * was still what Galaxus sold on 10.12). Requesting a rebuild right after the variant write closes
 * that gap to the rebuild time (~2.5 h), while the hourly `partner-stock-sync` keeps pushing the
 * snapshot in the meantime.
 */
export type PartnerImportRebuildDecision = {
  rebuild: boolean;
  reason: "dry_run" | "no_origin" | "below_min_changed" | "changed";
};

/** Rows changed below this count do not justify a 2.5 h rebuild; the nightly one covers them. */
export function partnerImportRebuildMinChanged(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.GALAXUS_PARTNER_REBUILD_MIN_CHANGED ?? 1000);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1000;
}

export function decidePartnerImportSnapshotRebuild(params: {
  changed: number;
  dryRun: boolean;
  origin: string | null;
  minChanged?: number;
}): PartnerImportRebuildDecision {
  if (params.dryRun) return { rebuild: false, reason: "dry_run" };
  if (!params.origin) return { rebuild: false, reason: "no_origin" };
  const min = params.minChanged ?? partnerImportRebuildMinChanged();
  if (params.changed < Math.max(min, 1)) return { rebuild: false, reason: "below_min_changed" };
  return { rebuild: true, reason: "changed" };
}

/** Write batch sizes for the import, tunable without a deploy. */
export function partnerImportWriteBatches(env: NodeJS.ProcessEnv = process.env): {
  mapping: number;
  supplierUpdate: number;
} {
  const clamp = (raw: unknown, def: number, min: number, max: number) => {
    const n = Number(raw ?? def);
    if (!Number.isFinite(n) || n <= 0) return def;
    return Math.min(Math.max(Math.floor(n), min), max);
  };
  return {
    // VariantMapping upsert JOIN-filters missing SupplierVariant rows (FK-safe), so the old
    // 100-row batches only cost round trips: 1.25 M NER targets = 25 000 statements ≈ 2 h.
    mapping: clamp(env.GALAXUS_PARTNER_MAPPING_BATCH, 1000, 100, 2000),
    supplierUpdate: clamp(env.GALAXUS_PARTNER_SV_UPDATE_BATCH, 500, 50, 1000),
  };
}
