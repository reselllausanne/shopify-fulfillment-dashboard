import { createHash } from "crypto";
import { prisma } from "@/app/lib/prisma";
import { withTransientDbRetry } from "@/galaxus/exports/transientDbRetry";
import { GALAXUS_PRICE_CURRENCY, GALAXUS_PRICE_MODEL } from "@/galaxus/edi/config";
import { toCsv } from "@/galaxus/exports/csv";
import { GALAXUS_OFFER_ROUTE_HEADER } from "@/galaxus/warehouse/delivery48h";
import { runGalaxusExportGET } from "@/galaxus/ops/internalExportGet";
import { skipGalaxusFeedValidationForTrigger } from "@/galaxus/feedExecutor";
import { enqueueOpsBackgroundJob } from "@/galaxus/ops/enqueueOpsBackgroundJob";
import { runOpsJob } from "@/galaxus/ops/jobRunner";
import { OPS_SNAPSHOT_REBUILD_JOB } from "@/galaxus/ops/opsBackgroundJobs";
import { reconcileDeletedKeysByBucket } from "@/galaxus/exports/snapshotDeleteReconcile";
import {
  applySnapshotDiff,
  upsertPatchedSnapshotRows,
  useDiffSnapshotRebuild,
} from "@/galaxus/exports/snapshotDiffApply";
import {
  expandProviderKeysWithGtinSiblings,
  findGtinElectionLosers,
  loadListingAliasCores,
  gtinCoreOfProviderKey,
  liveWinnerKeyByGtin,
} from "@/galaxus/exports/gtinElection";

export { useDiffSnapshotRebuild };
import {
  clearSnapshotLocalCache,
  readSnapshotLocalCache,
  writeSnapshotLocalCache,
} from "@/galaxus/exports/feedSnapshotLocalCache";

export const GALAXUS_STOCK_CSV_HEADERS = [
  "ProviderKey",
  "QuantityOnStock",
  "RestockTime",
  "RestockDate",
  "MinimumOrderQuantity",
  "OrderQuantitySteps",
  "TradeUnit",
  "LogisticUnit",
  "WarehouseCountry",
  "WarehouseId",
  "DirectDeliverySupported",
  "DeliveryRouteId",
] as const;

const SNAPSHOT_META_ID = "default";
const CHUNK_SIZE = 3000;
export const FEED_SNAPSHOT_REBUILD_JOB = "ops-feed-snapshot-rebuild";
const SNAPSHOT_REBUILD_STALE_MS = 2 * 60 * 60 * 1000;

type SnapshotRebuildJobRun = {
  startedAt: Date | string;
  finishedAt: Date | string;
  success?: boolean;
  errorMessage?: string | null;
  resultJson?: unknown;
};

export async function getLatestFeedSnapshotRebuildJobRun() {
  return (prisma as any).galaxusJobRun.findFirst({
    where: { jobName: FEED_SNAPSHOT_REBUILD_JOB },
    orderBy: { startedAt: "desc" },
  });
}

/** Job run rows are created with finishedAt = startedAt until the handler completes. */
export function isFeedSnapshotRebuildRunning(
  run: SnapshotRebuildJobRun | null | undefined
): boolean {
  if (!run?.startedAt || !run?.finishedAt) return false;
  const startedMs = new Date(run.startedAt).getTime();
  const finishedMs = new Date(run.finishedAt).getTime();
  if (finishedMs > startedMs) return false;
  if (
    run.success === false &&
    !run.errorMessage &&
    run.resultJson == null &&
    Date.now() - startedMs > 10 * 60 * 1000
  ) {
    return false;
  }
  if (Date.now() - startedMs > SNAPSHOT_REBUILD_STALE_MS) return false;
  return true;
}

export async function startFeedSnapshotRebuildAsync(origin: string): Promise<{
  ok: boolean;
  accepted?: boolean;
  error?: string;
  status?: number;
}> {
  const latest = await getLatestFeedSnapshotRebuildJobRun();
  if (isFeedSnapshotRebuildRunning(latest)) {
    return { ok: false, error: "Feed snapshot rebuild already running", status: 409 };
  }

  return enqueueOpsBackgroundJob({
    jobType: OPS_SNAPSHOT_REBUILD_JOB,
    origin,
    groupKey: OPS_SNAPSHOT_REBUILD_JOB,
  });
}

export function defaultOfferCsvHeaders(): string[] {
  const currency = GALAXUS_PRICE_CURRENCY || "CHF";
  const isMerchant = GALAXUS_PRICE_MODEL.toLowerCase() === "merchant";
  const priceHeader = isMerchant
    ? `SalesPriceExclVat_${currency}`
    : `PurchasePriceExclVat_${currency}`;
  return isMerchant
    ? ["ProviderKey", priceHeader, "VatRatePercentage", GALAXUS_OFFER_ROUTE_HEADER]
    : [
        "ProviderKey",
        priceHeader,
        "SuggestedRetailPriceInclVat_CHF",
        "VatRatePercentage",
        GALAXUS_OFFER_ROUTE_HEADER,
      ];
}

export function parseCsvToRows(csv: string): {
  headers: string[];
  rows: Array<Record<string, string>>;
} {
  const lines = csv.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };

  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };

  const headers = parseLine(lines[0]);
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseLine(lines[i]);
    const row: Record<string, string> = {};
    headers.forEach((header, idx) => {
      row[header] = cells[idx] ?? "";
    });
    const providerKey = String(row.ProviderKey ?? "").trim();
    if (!providerKey) continue;
    rows.push(row);
  }
  return { headers, rows };
}

function snapshotMaxAgeMs(): number {
  const hours = Number(process.env.GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS ?? 48);
  return Math.max(1, hours) * 3600 * 1000;
}

export async function getFeedSnapshotMeta() {
  return (prisma as any).galaxusFeedSnapshotMeta.findUnique({
    where: { id: SNAPSHOT_META_ID },
  });
}

/**
 * Bump whenever export filtering rules change (assortment policy, gates): snapshots
 * rebuilt earlier still carry rows the new rules drop, so uploads fall back to live.
 */
/** Bump when assortment/pricing rules change so uploads skip stale snapshots until rebuild. */
export const GALAXUS_FEED_RULES_CHANGED_AT = new Date("2026-11-28T15:00:00Z");

export async function isFeedSnapshotReady(scope: "stock" | "offer"): Promise<boolean> {
  const meta = await getFeedSnapshotMeta();
  if (!meta?.rebuiltAt) return false;
  const rebuiltAt = new Date(meta.rebuiltAt);
  if (rebuiltAt < GALAXUS_FEED_RULES_CHANGED_AT) return false;
  const ageMs = Date.now() - rebuiltAt.getTime();
  if (ageMs > snapshotMaxAgeMs()) return false;
  const count = scope === "stock" ? meta.stockRowCount : meta.offerRowCount;
  return Number(count) > 0;
}

/**
 * Patch/upsert into existing stock+offer snapshot tables even when uploads must
 * fall back to live (rules bump / age). Reconcile + stx-refresh patches were
 * no-oping while RULES_CHANGED_AT > rebuiltAt, leaving Magia/Phantom etc. at
 * stale PurchasePrice (86 CHF while StockX ask 260+).
 */
export async function canPatchFeedSnapshotTables(): Promise<boolean> {
  const meta = await getFeedSnapshotMeta();
  return Number(meta?.stockRowCount ?? 0) > 0 && Number(meta?.offerRowCount ?? 0) > 0;
}

export function shouldUseFeedSnapshotForTrigger(
  triggerSource?: string | null,
  scope?: "stock" | "offer"
): boolean {
  if (scope && String(process.env.GALAXUS_FEED_SNAPSHOT_ALWAYS ?? "").trim() === "1") {
    return true;
  }
  return skipGalaxusFeedValidationForTrigger(triggerSource);
}

async function bulkReplaceSnapshotRows(params: {
  table: "stock" | "offer";
  headers: string[];
  rows: Array<Record<string, string>>;
}) {
  const prismaAny = prisma as any;
  const model =
    params.table === "stock"
      ? prismaAny.galaxusFeedStockSnapshot
      : prismaAny.galaxusFeedOfferSnapshot;
  const now = new Date();

  await withTransientDbRetry("snapshot-delete-all", () => model.deleteMany({}));

  for (let offset = 0; offset < params.rows.length; offset += CHUNK_SIZE) {
    const chunk = params.rows.slice(offset, offset + CHUNK_SIZE);
    const chunkLabel = `snapshot-create-chunk-${offset / CHUNK_SIZE}`;
    await withTransientDbRetry(chunkLabel, () =>
      model.createMany({
        data: chunk.map((row) => ({
          providerKey: String(row.ProviderKey ?? "").trim(),
          rowJson: row,
          updatedAt: now,
        })),
        skipDuplicates: true,
      })
    );
  }
}

async function persistSnapshotRows(params: {
  table: "stock" | "offer";
  headers: string[];
  rows: Array<Record<string, string>>;
  exportStartedAt: Date;
}): Promise<void> {
  if (!useDiffSnapshotRebuild()) {
    await bulkReplaceSnapshotRows(params);
    return;
  }
  const result = await applySnapshotDiff({
    table: params.table === "stock" ? "GalaxusFeedStockSnapshot" : "GalaxusFeedOfferSnapshot",
    rows: params.rows,
    exportStartedAt: params.exportStartedAt,
  });
  console.info("[GALAXUS][FEED][SNAPSHOT] diff applied", { table: params.table, ...result });
}

/** Clear `rebuiltAt` so the snapshot path is skipped and exports fall back to live. */
export async function invalidateFeedSnapshot(): Promise<void> {
  await (prisma as any).galaxusFeedSnapshotMeta.updateMany({
    where: { id: SNAPSHOT_META_ID },
    data: { rebuiltAt: null, stockRowCount: 0, offerRowCount: 0 },
  });
}

/**
 * Chunked `createMany` can silently land fewer rows than parsed (duplicate ProviderKeys
 * are skipped, a chunk can fail). Publishing a short feed is worse than publishing none.
 */
async function assertSnapshotRowCounts(expected: {
  stockExpected: number;
  offerExpected: number;
}): Promise<void> {
  const prismaAny = prisma as any;
  const [stockCount, offerCount] = await Promise.all([
    withTransientDbRetry<number>("snapshot-assert-stock-count", () => prismaAny.galaxusFeedStockSnapshot.count()),
    withTransientDbRetry<number>("snapshot-assert-offer-count", () => prismaAny.galaxusFeedOfferSnapshot.count()),
  ]);

  const shortfall = (actual: number, target: number) => target > 0 && actual < target * 0.99;
  if (shortfall(stockCount, expected.stockExpected) || shortfall(offerCount, expected.offerExpected)) {
    throw new Error(
      `Snapshot rebuild incomplete — stock ${stockCount}/${expected.stockExpected}, offer ${offerCount}/${expected.offerExpected}. Snapshot left invalid; exports stay on the live path.`
    );
  }
}

async function fetchExportCsv(origin: string, path: string): Promise<string> {
  const url = `${origin}${path}`;
  const res = await runGalaxusExportGET(url);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Export failed ${path}: ${res.status} ${body.slice(0, 200)}`);
  }
  return res.text();
}

function maybeExposeGc(): void {
  try {
    if (typeof global.gc === "function") global.gc();
  } catch {
    // expose-gc not enabled — ignore
  }
}

/**
 * Stock + offer exports each peak near the old-space limit when run in-process.
 * Never build both at once (Promise.all doubled the heap and OOMed ~8GB during
 * stock paginate). Build → parse → persist → free → GC, one scope at a time.
 */
export async function rebuildFeedSnapshotFromExports(origin: string): Promise<{
  stockRows: number;
  offerRows: number;
  ms: number;
}> {
  const startedAt = Date.now();

  const diffMode = useDiffSnapshotRebuild();
  console.info("[GALAXUS][FEED][SNAPSHOT] rebuild phase", { phase: "export-stock", diffMode });
  // Patches written after this instant are fresher than the export; diff-apply leaves them be.
  const stockExportStartedAt = new Date();
  let stockCsv = await fetchExportCsv(origin, "/api/galaxus/export/stock?all=1");
  const stockParsed = parseCsvToRows(stockCsv);
  stockCsv = "";
  maybeExposeGc();
  const stockRowCount = stockParsed.rows.length;
  if (stockRowCount === 0) {
    throw new Error(`Refusing to rebuild snapshot from empty export (stock=0)`);
  }

  // Legacy path only: delete-then-insert across two tables cannot be one transaction at this
  // row count, so a crash mid-rebuild would leave truncated tables still flagged ready by the
  // previous run's `rebuiltAt` — and a truncated offer CSV delists every product missing from
  // it. Diff-apply never truncates, so the snapshot can stay valid (patches + readers keep working).
  if (!diffMode) await invalidateFeedSnapshot();

  await persistSnapshotRows({
    table: "stock",
    headers: [...GALAXUS_STOCK_CSV_HEADERS],
    rows: stockParsed.rows,
    exportStartedAt: stockExportStartedAt,
  });
  stockParsed.rows.length = 0;
  maybeExposeGc();

  console.info("[GALAXUS][FEED][SNAPSHOT] rebuild phase", {
    phase: "export-offer",
    stockRowsPersisted: stockRowCount,
  });
  const offerExportStartedAt = new Date();
  let offerCsv = await fetchExportCsv(origin, "/api/galaxus/export/offer?all=1");
  const offerParsed = parseCsvToRows(offerCsv);
  offerCsv = "";
  maybeExposeGc();
  const offerHeaders =
    offerParsed.headers.length > 0 ? offerParsed.headers : defaultOfferCsvHeaders();
  const offerRowCount = offerParsed.rows.length;
  if (offerRowCount === 0) {
    throw new Error(
      `Refusing to rebuild snapshot from empty export (stock=${stockRowCount}, offer=0)`
    );
  }

  await persistSnapshotRows({
    table: "offer",
    headers: offerHeaders,
    rows: offerParsed.rows,
    exportStartedAt: offerExportStartedAt,
  });
  offerParsed.rows.length = 0;
  maybeExposeGc();

  try {
    await assertSnapshotRowCounts({
      stockExpected: stockRowCount,
      offerExpected: offerRowCount,
    });
  } catch (err) {
    // Diff mode keeps the snapshot valid throughout; a failed count check must still take it
    // out of service (the legacy path is already invalid at this point).
    if (diffMode) await invalidateFeedSnapshot().catch(() => undefined);
    throw err;
  }

  const now = new Date();
  await (prisma as any).galaxusFeedSnapshotMeta.upsert({
    where: { id: SNAPSHOT_META_ID },
    create: {
      id: SNAPSHOT_META_ID,
      stockRowCount,
      offerRowCount,
      stockHeadersJson: [...GALAXUS_STOCK_CSV_HEADERS],
      offerHeadersJson: offerHeaders,
      rebuiltAt: now,
      updatedAt: now,
    },
    update: {
      stockRowCount,
      offerRowCount,
      stockHeadersJson: [...GALAXUS_STOCK_CSV_HEADERS],
      offerHeadersJson: offerHeaders,
      rebuiltAt: now,
      updatedAt: now,
    },
  });

  console.info("[GALAXUS][FEED][SNAPSHOT] rebuilt", {
    stockRows: stockRowCount,
    offerRows: offerRowCount,
    ms: Date.now() - startedAt,
  });

  return {
    stockRows: stockRowCount,
    offerRows: offerRowCount,
    ms: Date.now() - startedAt,
  };
}

export function missingProviderKeys(
  requested: string[],
  rows: Array<Record<string, string>>
): string[] {
  const present = new Set(rows.map((row) => String(row.ProviderKey ?? "").trim()).filter(Boolean));
  return requested.filter((key) => !present.has(key));
}

export async function patchFeedSnapshotsForProviderKeys(params: {
  origin: string;
  providerKeys: string[];
  /**
   * When true (default) keys the live export no longer emits are deleted from the snapshot
   * (a real gate change, e.g. hard-removed supplier). Pass false for the periodic reconcile:
   * a transient thin-ask / export blip must only ever UPDATE a row, never remove a still-in-DB
   * offer — otherwise the item silently leaves the file while Galaxus keeps selling it cached.
   */
  deleteStale?: boolean;
}): Promise<{ patched: number }> {
  const deleteStale = params.deleteStale !== false;
  const keys = Array.from(
    new Set(params.providerKeys.map((k) => String(k ?? "").trim()).filter(Boolean))
  );
  if (keys.length === 0) return { patched: 0 };

  // Patch into DB snap even when uploads are forced live (rules bump). Blocking
  // patches here left underwater STX offers frozen until the next full rebuild.
  if (!(await canPatchFeedSnapshotTables())) return { patched: 0 };

  // Same-GTIN siblings join the export so the patch runs the same one-offer-per-GTIN election
  // as the full rebuild. Without them a refreshed loser (STX 95.28) is re-published next to
  // the winner (NER 50) until the next rebuild.
  let exportKeys = keys;
  let publishedSiblings: string[] = [];
  let siblingsByKey = new Map<string, string[]>();
  try {
    const expanded = await expandProviderKeysWithGtinSiblings(keys);
    exportKeys = expanded.keys;
    publishedSiblings = expanded.publishedSiblings;
    siblingsByKey = expanded.siblingsByKey;
  } catch (err: any) {
    console.warn("[snapshot-patch] GTIN sibling lookup failed — patching requested keys only", {
      message: err?.message ?? String(err),
    });
  }

  const exportFor = async (forKeys: string[]) => {
    const encoded = encodeURIComponent(forKeys.join(","));
    const [stockCsv, offerCsv] = await Promise.all([
      fetchExportCsv(params.origin, `/api/galaxus/export/stock?all=1&providerKeys=${encoded}`),
      fetchExportCsv(params.origin, `/api/galaxus/export/offer?all=1&providerKeys=${encoded}`),
    ]);
    return { stock: parseCsvToRows(stockCsv).rows, offer: parseCsvToRows(offerCsv).rows };
  };

  const first = await exportFor(exportKeys);
  const stockParsed = { rows: first.stock };
  const offerParsed = { rows: first.offer };
  // A winner may go out under a listing alias whose digits name another barcode: without its product core the
  // siblings look uncovered and a loser (e.g. our WHS_ row) would get its solo export back next to it.
  let aliasCores = new Map<string, string[]>();
  const knownCores = new Set(
    [...exportKeys, ...publishedSiblings].map((k) => gtinCoreOfProviderKey(k)).filter(Boolean) as string[]
  );
  const foreignKeys = Array.from(
    new Set(
      [...stockParsed.rows, ...offerParsed.rows]
        .map((row) => String(row.ProviderKey ?? "").trim())
        .filter((key) => key && !knownCores.has(gtinCoreOfProviderKey(key) ?? ""))
    )
  );
  if (foreignKeys.length > 0) {
    try {
      aliasCores = await loadListingAliasCores(foreignKeys);
    } catch (err: any) {
      console.warn("[snapshot-patch] listing alias cores unreadable", { message: err?.message ?? String(err) });
    }
  }
  const losers = findGtinElectionLosers(
    [...exportKeys, ...publishedSiblings],
    stockParsed.rows,
    offerParsed.rows,
    aliasCores
  );

  // A requested key whose product has no live row only because siblings joined (winner blocked
  // or published at 0) gets its old solo export back, so the patch never darkens a product.
  const liveCores = liveWinnerKeyByGtin(stockParsed.rows, offerParsed.rows, aliasCores);
  const firstOfferKeys = new Set(offerParsed.rows.map((row) => String(row.ProviderKey ?? "").trim()));
  const soloKeys = keys.filter((key) => {
    if (!siblingsByKey.has(key) || losers.has(key) || firstOfferKeys.has(key)) return false;
    const core = gtinCoreOfProviderKey(key);
    return !core || !liveCores.has(core);
  });
  if (soloKeys.length > 0) {
    const solo = await exportFor(soloKeys);
    stockParsed.rows.push(...solo.stock);
    offerParsed.rows.push(...solo.offer);
  }

  const now = new Date();
  const prismaAny = prisma as any;

  // One statement per table (per 1000 keys) instead of one upsert per row.
  // Rows are always rewritten, identical or not, exactly like the sequential upserts this
  // replaces: findStaleStxStockKeys compares SupplierVariant.updatedAt with the stock row's
  // updatedAt, and a rebuild in flight relies on the offer row's bump. Skipping identical
  // offer rows (supported by upsertPatchedSnapshotRows) would save little WAL for a subtle
  // risk, so it stays off.
  await upsertPatchedSnapshotRows({
    table: "GalaxusFeedStockSnapshot",
    rows: stockParsed.rows,
    writtenAt: now,
    rebuildJobName: FEED_SNAPSHOT_REBUILD_JOB,
    bumpUnchanged: true,
  });
  await upsertPatchedSnapshotRows({
    table: "GalaxusFeedOfferSnapshot",
    rows: offerParsed.rows,
    writtenAt: now,
    rebuildJobName: FEED_SNAPSHOT_REBUILD_JOB,
    bumpUnchanged: true,
  });

  // Keys the live export no longer emits (newly gated / blocked) must leave the snapshot,
  // otherwise the stale row keeps the offer published until the next full rebuild.
  // Election losers always leave, even with deleteStale=false: another key of their GTIN is
  // live in this very export, so their absence is not a blip.
  const loserKeys = Array.from(losers);
  const blipCandidates = keys.filter((key) => !losers.has(key));
  const staleStock = [
    ...missingProviderKeys(loserKeys, stockParsed.rows),
    ...(deleteStale ? missingProviderKeys(blipCandidates, stockParsed.rows) : []),
  ];
  const staleOffer = [
    ...loserKeys,
    ...(deleteStale ? missingProviderKeys(blipCandidates, offerParsed.rows) : []),
  ];
  if (!deleteStale) {
    const skipped =
      missingProviderKeys(blipCandidates, stockParsed.rows).length +
      missingProviderKeys(blipCandidates, offerParsed.rows).length;
    if (skipped > 0) {
      console.info("[snapshot-patch] deleteStale=false, kept rows the export skipped", { skipped });
    }
  }
  if (loserKeys.length > 0 || soloKeys.length > 0) {
    console.info("[snapshot-patch] GTIN election", {
      requested: keys.length,
      exported: exportKeys.length,
      losers: loserKeys.length,
      soloFallback: soloKeys.length,
      sampleLosers: loserKeys.slice(0, 5),
    });
  }
  if (staleStock.length > 0) {
    await withTransientDbRetry("snapshot-patch-stale-stock-delete", () =>
      prismaAny.galaxusFeedStockSnapshot.deleteMany({ where: { providerKey: { in: staleStock } } })
    );
  }
  if (staleOffer.length > 0) {
    await withTransientDbRetry("snapshot-patch-stale-offer-delete", () =>
      prismaAny.galaxusFeedOfferSnapshot.deleteMany({ where: { providerKey: { in: staleOffer } } })
    );
  }

  return { patched: keys.length };
}

type SnapshotPullBatch = { providerKey: string; rowJson: unknown; updatedAt: Date };

async function pullSnapshotRows(
  model: any,
  where: Record<string, unknown> | undefined,
  into: Map<string, Record<string, string>>
): Promise<{ pulled: number; maxUpdatedAtMs: number }> {
  let pulled = 0;
  let maxUpdatedAtMs = 0;
  let cursor: string | undefined;
  for (;;) {
    const batchLabel = `snapshot-pull-page-${cursor ?? "start"}`;
    const batch: SnapshotPullBatch[] = await withTransientDbRetry(batchLabel, () =>
      model.findMany({
        ...(where ? { where } : {}),
        orderBy: { providerKey: "asc" },
        take: CHUNK_SIZE,
        ...(cursor ? { cursor: { providerKey: cursor }, skip: 1 } : {}),
        select: { providerKey: true, rowJson: true, updatedAt: true },
      })
    );
    if (batch.length === 0) break;
    for (const item of batch) {
      into.set(item.providerKey, item.rowJson as Record<string, string>);
      const t = new Date(item.updatedAt).getTime();
      if (Number.isFinite(t) && t > maxUpdatedAtMs) maxUpdatedAtMs = t;
      pulled += 1;
    }
    cursor = batch[batch.length - 1]?.providerKey;
    if (batch.length < CHUNK_SIZE) break;
  }
  return { pulled, maxUpdatedAtMs };
}

const MISSING_ROW_FETCH_CHUNK = 2000;

/** Load the given keys into `into`; returns how many of them still exist. */
export async function fetchSnapshotRowsByKeys(
  model: any,
  keys: string[],
  into: Map<string, Record<string, string>>
): Promise<number> {
  let fetched = 0;
  for (let offset = 0; offset < keys.length; offset += MISSING_ROW_FETCH_CHUNK) {
    const part = keys.slice(offset, offset + MISSING_ROW_FETCH_CHUNK);
    const batch: Array<{ providerKey: string; rowJson: unknown }> = await withTransientDbRetry(
      "snapshot-missing-row-fetch",
      () =>
        model.findMany({
          where: { providerKey: { in: part } },
          select: { providerKey: true, rowJson: true },
        })
    );
    for (const item of batch) {
      into.set(item.providerKey, item.rowJson as Record<string, string>);
      fetched += 1;
    }
  }
  return fetched;
}

/** Re-pull rows written up to this long before the watermark (same-timestamp races). */
const SNAPSHOT_INCREMENTAL_OVERLAP_MS = 60_000;

/**
 * Load snapshot rows for CSV export — from the local disk cache plus an incremental
 * DB pull (`updatedAt` > watermark) instead of re-reading the full ~1.6M-row table
 * from Supabase on every push. Deletes are detected via a row-count mismatch and
 * reconciled with a key-only pull; any remaining drift falls back to a full reload.
 */
async function loadSnapshotCsv(scope: "stock" | "offer"): Promise<{ csv: string; count: number }> {
  const meta = await getFeedSnapshotMeta();
  const prismaAny = prisma as any;
  const headers: string[] =
    scope === "stock"
      ? (meta?.stockHeadersJson as string[]) ?? [...GALAXUS_STOCK_CSV_HEADERS]
      : (meta?.offerHeadersJson as string[]) ?? defaultOfferCsvHeaders();

  const model =
    scope === "stock" ? prismaAny.galaxusFeedStockSnapshot : prismaAny.galaxusFeedOfferSnapshot;
  const rebuiltAtIso = meta?.rebuiltAt ? new Date(meta.rebuiltAt).toISOString() : null;

  let rows = new Map<string, Record<string, string>>();
  let maxUpdatedAtMs = 0;
  let source: "cache-incremental" | "full-pull" = "full-pull";
  let pulledRows = 0;
  let cacheMutated = true;

  const cached = rebuiltAtIso
    ? await readSnapshotLocalCache(scope).catch((err: any) => {
        console.warn("[GALAXUS][FEED][SNAPSHOT] local cache read failed — full pull", {
          scope,
          error: err?.message ?? String(err),
        });
        return null;
      })
    : null;

  if (cached && cached.rebuiltAt === rebuiltAtIso) {
    rows = cached.rows;
    maxUpdatedAtMs = cached.maxUpdatedAtMs;
    const since = new Date(Math.max(0, maxUpdatedAtMs - SNAPSHOT_INCREMENTAL_OVERLAP_MS));
    const changed = await pullSnapshotRows(model, { updatedAt: { gte: since } }, rows);
    pulledRows = changed.pulled;
    // The overlap window re-pulls the last already-cached rows on every push; only a
    // strictly newer updatedAt means the table actually changed since the cache write.
    cacheMutated = changed.maxUpdatedAtMs > maxUpdatedAtMs;
    if (changed.maxUpdatedAtMs > maxUpdatedAtMs) maxUpdatedAtMs = changed.maxUpdatedAtMs;
    source = "cache-incremental";

    // Patches can also DELETE rows (keys the live export stopped emitting). Upserts all
    // bump `updatedAt` and are caught above, so a count mismatch can only mean deletes
    // (or drift) — reconcile with a key-only pull, and full-reload if that is not enough.
    const dbCount: number = await withTransientDbRetry<number>("snapshot-count", () => model.count());
    if (rows.size !== dbCount) {
      // Cheap path first: per-prefix counts (~200 KB) → pull keys only for buckets that differ.
      // Falls back to the full key pull (~45 MB) if it is not applicable or errors.
      let reconciled = null as Awaited<ReturnType<typeof reconcileDeletedKeysByBucket>>;
      try {
        reconciled = await reconcileDeletedKeysByBucket(
          scope === "stock" ? "GalaxusFeedStockSnapshot" : "GalaxusFeedOfferSnapshot",
          rows
        );
      } catch (err: any) {
        console.warn("[GALAXUS][FEED][SNAPSHOT] bucket reconcile failed — full key pull", {
          scope,
          error: err?.message ?? String(err),
        });
      }
      // What the cache must hold once reconciled. The bucket reconcile reads the table after
      // `dbCount` was taken, so its own view of the table is the reference (comparing against
      // the older `dbCount` turned every concurrent patch into a full reload).
      let expectedCount = dbCount;
      if (reconciled !== null) {
        expectedCount = reconciled.dbRowCount;
        if (reconciled.missingKeys.length > 0) {
          // Rows the cache never saw: fetch just these by primary key instead of reloading
          // the whole table. The watermark is left alone (these rows are not a pull horizon).
          try {
            const fetched = await fetchSnapshotRowsByKeys(model, reconciled.missingKeys, rows);
            // A key deleted since the reconcile is simply gone — not drift.
            expectedCount -= reconciled.missingKeys.length - fetched;
          } catch (err: any) {
            console.warn("[GALAXUS][FEED][SNAPSHOT] missing-row fetch failed — full reload", {
              scope,
              error: err?.message ?? String(err),
            });
          }
        }
      }
      if (reconciled === null && rows.size !== dbCount) {
        const keyRows: Array<{ providerKey: string }> = await withTransientDbRetry(
          "snapshot-key-pull",
          () => model.findMany({ select: { providerKey: true } })
        );
        const keep = new Set(keyRows.map((row) => row.providerKey));
        for (const key of Array.from(rows.keys())) {
          if (!keep.has(key)) rows.delete(key);
        }
      }
      cacheMutated = true;
      if (rows.size !== expectedCount) {
        console.warn("[GALAXUS][FEED][SNAPSHOT] cache drift — full reload", {
          scope,
          cacheRows: rows.size,
          dbCount: expectedCount,
        });
        await clearSnapshotLocalCache(scope);
        rows = new Map();
        const full = await pullSnapshotRows(model, undefined, rows);
        pulledRows = full.pulled;
        maxUpdatedAtMs = full.maxUpdatedAtMs;
        source = "full-pull";
      }
    }
  } else {
    const full = await pullSnapshotRows(model, undefined, rows);
    pulledRows = full.pulled;
    maxUpdatedAtMs = full.maxUpdatedAtMs;
  }

  // Rewriting ~1.6M JSONL lines (~300MB) per push is pure waste when nothing changed —
  // most pushes touch a handful of keys in ONE scope and none in the other.
  if (rebuiltAtIso && cacheMutated) {
    await writeSnapshotLocalCache(scope, { rebuiltAt: rebuiltAtIso, maxUpdatedAtMs, rows }).catch(
      (err: any) => {
        console.warn("[GALAXUS][FEED][SNAPSHOT] local cache write failed (non-fatal)", {
          scope,
          error: err?.message ?? String(err),
        });
      }
    );
  }

  console.info("[GALAXUS][FEED][SNAPSHOT] load", {
    scope,
    source,
    rows: rows.size,
    pulledFromDb: pulledRows,
  });

  // Deterministic order so the upload sha256 skip-unchanged check stays stable run-to-run.
  const sortedKeys = Array.from(rows.keys()).sort();
  const rowList = sortedKeys.map((key) => rows.get(key)!);
  const csv = toCsv(headers, rowList);
  return { csv, count: rowList.length };
}

export async function tryExportCsvFromSnapshot(params: {
  scope: "stock" | "offer";
  triggerSource?: string | null;
}): Promise<{ csv: string; count: number; source: "snapshot" } | null> {
  if (!shouldUseFeedSnapshotForTrigger(params.triggerSource, params.scope)) return null;
  if (!(await isFeedSnapshotReady(params.scope))) return null;

  const startedAt = Date.now();
  const out = await loadSnapshotCsv(params.scope);
  console.info("[GALAXUS][FEED][SNAPSHOT] export", {
    scope: params.scope,
    rows: out.count,
    ms: Date.now() - startedAt,
    checksum: createHash("sha256").update(out.csv).digest("hex").slice(0, 16),
  });
  return { ...out, source: "snapshot" };
}
