import { randomUUID, createHash } from "crypto";
import { warehouseBarcodeDuplicateKeys } from "@/galaxus/exports/warehouseBarcodeDuplicates";
import { prisma } from "@/app/lib/prisma";
import {
  GALAXUS_FEED_UPLOADS_DISABLED,
  GALAXUS_FEED_UPLOADS_MANUAL_ONLY,
} from "@/galaxus/config";
import {
  GALAXUS_SFTP_HOST,
  GALAXUS_PROVIDER_NAME,
  GALAXUS_ASSORTMENT_FILE,
  GALAXUS_SFTP_FEEDS_DIR,
  GALAXUS_SFTP_IN_DIR,
  GALAXUS_SFTP_OUT_DIR,
  GALAXUS_SFTP_FEED_UPLOAD_TIMEOUT_MS,
  GALAXUS_SFTP_PASSWORD,
  GALAXUS_SFTP_PORT,
  GALAXUS_SFTP_USER,
  GALAXUS_SUPPLIER_ID,
  assertSftpConfig,
} from "@/galaxus/edi/config";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  uploadLocalFileTempThenRename,
  uploadTempThenRename,
  withSftp,
} from "@/galaxus/edi/sftpClient";
import { runGalaxusExportGET } from "@/galaxus/ops/internalExportGet";
import { releaseStaleLiquidationLocks } from "@/shopify/inventory/staleLiquidationLocks";
import { streamCsvToFile } from "@/galaxus/exports/csv";
import { buildMasterSpecsFeedExport } from "@/galaxus/exports/masterSpecsFeed";
import { countCriticalGtinIssues, collectCriticalGtinProviderKeys, filterCsvByProviderKeys } from "@/galaxus/exports/feedValidation";
import { loadWelCardOmitProviderKeys } from "@/galaxus/exports/welFeedOmit";
import { loadStxFeedGateProviderKeys } from "@/galaxus/exports/stxFeedGate";
import { shouldSkipGalaxusFeedCheckAll } from "@/galaxus/feedExecutor";
import {
  rebuildFeedSnapshotFromExports,
  tryExportCsvFromSnapshot,
} from "@/galaxus/exports/feedSnapshot";
import { syncGalaxusListingStockFromCsv } from "@/galaxus/exports/galaxusWasLiveKeys";
import { tryUploadMasterSpecsFromSnapshot } from "@/galaxus/ops/masterSpecsSnapshotUpload";
import type { FeedTriggerSource } from "@/galaxus/ops/types";

export type FeedUploadInput = {
  origin: string;
  type: string;
  manual?: boolean;
  supplier?: string | null;
  providerKeysRaw?: string;
  force?: boolean;
  limit?: number | null;
  provider?: string | null;
  assortment?: string | null;
  triggerSource?: FeedTriggerSource | string | null;
};

export type FeedUploadResult = {
  ok: boolean;
  status: number;
  runId?: string;
  error?: string;
  counts?: Record<string, number | null>;
  uploaded?: UploadedFile[];
  [key: string]: unknown;
};

export function parseFeedUploadRequest(request: Request): FeedUploadInput {
  const url = new URL(request.url);
  const sp = url.searchParams;
  const limitRaw = sp.get("limit");
  return {
    origin: url.origin,
    type: (sp.get("type") ?? "all").toLowerCase(),
    manual: ["1", "true", "yes"].includes((sp.get("manual") ?? "").toLowerCase()),
    supplier: sp.get("supplier"),
    providerKeysRaw: sp.get("providerKeys")?.trim() ?? "",
    force: ["1", "true", "yes"].includes((sp.get("force") ?? "").toLowerCase()),
    limit: limitRaw ? Math.max(1, Math.min(Number(limitRaw), 1000)) : null,
    provider: sp.get("provider")?.trim() || null,
    assortment: sp.get("assortment")?.trim() || null,
  };
}

type UploadedFile = {
  name: string;
  path: string;
  size: number;
};

function countCsvRows(csv: string): number {
  if (!csv) return 0;
  const lines = csv.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return 0;
  return Math.max(0, lines.length - 1); // exclude header
}

function normalizeProviderName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase() || "digitecgalaxus";
}

function hashContent(value: string | Buffer): string {
  const hash = createHash("sha256");
  hash.update(value);
  return hash.digest("hex");
}

/**
 * Checksum of the last feed we actually uploaded to a given SFTP path. Used to skip
 * a byte-identical re-upload (Galaxus drops identical files anyway). Keyed by
 * storagePointer so per-supplier filenames never collide. Fail-safe: any lookup
 * error returns null so the caller uploads rather than wrongly skipping.
 */
async function lastPushedChecksum(
  exportType: string,
  storagePointer: string
): Promise<string | null> {
  try {
    const row = await (prisma as any).galaxusExportManifest.findFirst({
      where: {
        exportType,
        storagePointer,
        uploadStatus: "uploaded",
        checksum: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { checksum: true },
    });
    return row?.checksum ?? null;
  } catch {
    return null;
  }
}

function extractSupplierKeysFromCsv(csv: string | Buffer): string[] {
  // Never materialize a multi-hundred-MB Buffer as one string — sample is enough for prefixes.
  const text = Buffer.isBuffer(csv)
    ? csv.subarray(0, Math.min(csv.length, 2_000_000)).toString("utf8")
    : csv;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length <= 1) return [];
  const suppliers = new Set<string>();
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const first = line.split(",")[0] ?? "";
    const providerKey = first.replace(/^"|"$/g, "").trim();
    const supplierKey = providerKey.split("_")[0]?.trim();
    if (supplierKey) suppliers.add(supplierKey);
  }
  return Array.from(suppliers.values()).sort();
}

function csvByteLength(csv: string | Buffer): number {
  return Buffer.isBuffer(csv) ? csv.length : Buffer.byteLength(csv);
}

/** Provider keys present in a CSV (first column, header stripped). */
function collectProviderKeysFromCsv(csv: string): Set<string> {
  const out = new Set<string>();
  if (!csv) return out;
  const lines = csv.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const first = line.split(",")[0] ?? "";
    const key = first.replace(/^"|"$/g, "").trim();
    if (key) out.add(key);
  }
  return out;
}

/** Keys of these CSVs that carry the barcode of one of our in-stock WHS_ rows (warehouseBarcodeDuplicates). */
async function loadWarehouseBarcodeDuplicateKeys(csvs: string[]): Promise<string[]> {
  const fileKeys = new Set<string>();
  for (const csv of csvs) for (const key of collectProviderKeysFromCsv(csv)) fileKeys.add(key);
  const whsInFiles = [...fileKeys].filter((key) => /^WHS_/i.test(key));
  if (!whsInFiles.length) return [];
  try {
    const rows = await prisma.supplierVariant.findMany({
      where: { providerKey: { in: whsInFiles }, stock: { gt: 0 } },
      select: { providerKey: true },
    });
    const inStock = new Set(rows.map((r) => String(r.providerKey ?? "")).filter(Boolean));
    return warehouseBarcodeDuplicateKeys(fileKeys, inStock);
  } catch (err) {
    console.warn("[GALAXUS][FEEDS][UPLOAD] warehouse barcode check skipped", err instanceof Error ? err.message : err);
    return [];
  }
}

/** Drop rows whose ProviderKey is not in `keep` (header preserved). */
function keepCsvRowsByProviderKey(
  csv: string,
  keep: Set<string>
): { csv: string; kept: number; dropped: number } {
  if (!csv) return { csv, kept: 0, dropped: 0 };
  const lines = csv.split(/\r?\n/);
  if (lines.length === 0) return { csv, kept: 0, dropped: 0 };
  const header = lines[0];
  const out: string[] = [header];
  let kept = 0;
  let dropped = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    const first = line.split(",")[0] ?? "";
    const key = first.replace(/^"|"$/g, "").trim();
    if (keep.has(key)) {
      out.push(line);
      kept += 1;
    } else {
      dropped += 1;
    }
  }
  const trailingNewline = csv.endsWith("\n") ? "\n" : "";
  return { csv: out.join("\n") + trailingNewline, kept, dropped };
}

function buildFeedFilename(
  type: "product" | "price" | "stock" | "specifications",
  providerName: string,
  assortmentFile: string
): string {
  const safeProvider = normalizeProviderName(providerName);
  const isAssortment = assortmentFile.toLowerCase() === type;
  const suffix = isAssortment ? "_assortment" : "";
  if (type === "price") return `PriceData_${safeProvider}${suffix}.csv`;
  if (type === "stock") return `StockData_${safeProvider}${suffix}.csv`;
  if (type === "specifications") return `SpecificationData_${safeProvider}${suffix}.csv`;
  return `ProductData_${safeProvider}${suffix}.csv`;
}

export async function runFeedUpload(input: FeedUploadInput): Promise<FeedUploadResult> {
  const runId = randomUUID();
  const startedAt = new Date();
  let auditId: string | null = null;
  // Temp dir holding streamed master/specs CSVs — cleaned up in finally.
  let tmpFeedDir: string | null = null;
  try {
    if (GALAXUS_FEED_UPLOADS_DISABLED) {
      return { ok: false, status: 403, error: "Feed uploads are disabled" };
    }
    const manual = Boolean(input.manual);
    if (GALAXUS_FEED_UPLOADS_MANUAL_ONLY && !manual) {
      return { ok: false, status: 403, error: "Feed uploads are manual-only" };
    }
    assertSftpConfig();
    await releaseStaleLiquidationLocks().catch((err) => {
      console.error("[GALAXUS][FEED] stale liquidation sweep failed", err);
    });
    const supplier = input.supplier ?? null;
    const rawType = (input.type ?? "all").toLowerCase();
    const type = rawType === "price" ? "offer" : rawType;
    const effectiveType = type === "stock-price" || type === "offer-stock" ? "offer-stock" : type;
    const force = Boolean(input.force);
    const limit = input.limit ?? null;
    if (limit && !["1", "true", "yes"].includes(String(process.env.GALAXUS_FEED_ALLOW_LIMIT ?? "").toLowerCase())) {
      return {
        ok: false,
        status: 400,
        error:
          "Partial feed uploads (limit=…) are blocked for SFTP. Use export preview/download endpoints for sampling.",
      };
    }
    const origin = input.origin;
    const supplierParam = supplier?.trim() ? `&supplier=${encodeURIComponent(supplier.trim())}` : "";
    const providerKeysRaw = input.providerKeysRaw?.trim() ?? "";
    const providerKeysParam = providerKeysRaw
      ? `&providerKeys=${encodeURIComponent(providerKeysRaw)}`
      : "";
    const limitParam = limit ? `&limit=${limit}` : "";
    const providerName = input.provider?.trim() || GALAXUS_PROVIDER_NAME || "digitecgalaxus";
    const assortmentFile = input.assortment?.trim() || GALAXUS_ASSORTMENT_FILE || "price";

    const masterUrl = `${origin}/api/galaxus/export/master?${limit ? "limit=" + limit : "all=1"}${supplierParam}${limitParam}${providerKeysParam}`;
    const stockUrl = `${origin}/api/galaxus/export/stock?${limit ? "limit=" + limit : "all=1"}${supplierParam}${limitParam}${providerKeysParam}`;
    const offerUrl = `${origin}/api/galaxus/export/offer?${limit ? "limit=" + limit : "all=1"}${supplierParam}${limitParam}${providerKeysParam}`;
    const specsUrl = `${origin}/api/galaxus/export/specifications?${limit ? "limit=" + limit : "all=1"}${supplierParam}${limitParam}${providerKeysParam}`;

    const needsMaster =
      effectiveType === "all" || effectiveType === "master" || effectiveType === "master-specs";
    const needsStock = effectiveType === "all" || effectiveType === "offer-stock" || effectiveType === "stock";
    const needsOffer = effectiveType === "all" || effectiveType === "offer-stock" || effectiveType === "offer";
    const needsSpecs =
      effectiveType === "all" ||
      effectiveType === "specs" ||
      effectiveType === "specifications" ||
      effectiveType === "master-specs";
    const useSinglePassMasterSpecs = effectiveType === "master-specs";
    auditId = (await (prisma as any).galaxusJobRun.create({
      data: {
        jobName: "feeds-upload",
        runId,
        supplierKey: supplier?.trim() || null,
        startedAt,
        finishedAt: startedAt,
        success: false,
      },
    }))?.id ?? null;

    if (
      useSinglePassMasterSpecs &&
      !supplier &&
      !providerKeysRaw &&
      String(process.env.GALAXUS_MASTER_SPECS_SNAPSHOT_UPLOAD ?? "1").trim() !== "0"
    ) {
      const masterName = buildFeedFilename("product", providerName, assortmentFile);
      const specsName = buildFeedFilename("specifications", providerName, assortmentFile);
      const snapshotResult = await tryUploadMasterSpecsFromSnapshot({
        runId,
        auditId,
        masterFilename: masterName,
        specsFilename: specsName,
        triggerSource: input.triggerSource ?? null,
      });
      if (snapshotResult) {
        return {
          ok: snapshotResult.ok,
          status: snapshotResult.status,
          runId: snapshotResult.runId,
          uploaded: snapshotResult.uploaded,
          counts: {
            master: snapshotResult.counts.master,
            stock: null,
            offer: null,
            specs: snapshotResult.counts.specs,
          },
          omittedByFeed: snapshotResult.omittedByFeed,
          error: snapshotResult.error,
          source: "snapshot",
        };
      }
      // Full-catalog live build OOMs (~10GB). Nightly cron rebuilds the snap first;
      // refuse live fallback unless explicitly armed for emergencies.
      const allowLive =
        String(process.env.GALAXUS_MASTER_SPECS_ALLOW_LIVE ?? "").trim() === "1";
      if (!allowLive) {
        const msg =
          "master-specs snapshot not ready — refusing live full-catalog build (OOM). Rebuild via scripts/run-master-specs-snapshot-rebuild.ts / galaxus-ops-cron.sh push-master-specs, or set GALAXUS_MASTER_SPECS_ALLOW_LIVE=1";
        console.error(`[GALAXUS][FEEDS][UPLOAD] ${msg}`);
        if (auditId) {
          await (prisma as any).galaxusJobRun.update({
            where: { id: auditId },
            data: {
              finishedAt: new Date(),
              success: false,
              errorMessage: msg,
            },
          });
        }
        return {
          ok: false,
          status: 503,
          runId,
          uploaded: [],
          counts: { master: null, stock: null, offer: null, specs: null },
          omittedByFeed: { master: 0, stock: 0, offer: 0, specs: 0 },
          error: msg,
          source: "snapshot-required",
        };
      }
      console.warn(
        "[GALAXUS][FEEDS][UPLOAD] master-specs snapshot not ready, GALAXUS_MASTER_SPECS_ALLOW_LIVE=1 — legacy build"
      );
    }

    let masterCsv: string | Buffer = "";
    let stockCsv = "";
    let offerCsv = "";
    let specsCsv: string | Buffer = "";
    let masterCount: number | null = null;
    let stockCount: number | null = null;
    let offerCount: number | null = null;
    let specsCount: number | null = null;
    let report: any = null;
    let masterHeaders: string[] | null = null;
    let specsHeaders: string[] | null = null;
    let masterRowsForFilter: Array<Record<string, string>> | null = null;
    let specsRowsForFilter: Array<Record<string, string>> | null = null;
    // Master/specs CSVs are streamed to disk (never a full Buffer in heap) and
    // uploaded from these temp files. Bytes are identical to toCsvBuffer.
    type StreamFile = { localPath: string; size: number; sha256: string; supplierKeys: string[] };
    let masterStreamFile: StreamFile | null = null;
    let specsStreamFile: StreamFile | null = null;

    if (useSinglePassMasterSpecs) {
      const providerKeys = providerKeysRaw
        .split(/[\n,]+/)
        .map((value) => value.trim())
        .filter(Boolean);
      const combined = await buildMasterSpecsFeedExport({
        supplier: supplier?.trim() || null,
        limit,
        providerKeys,
      });
      masterHeaders = combined.masterHeaders;
      specsHeaders = combined.specsHeaders;
      masterRowsForFilter = combined.masterRows;
      specsRowsForFilter = combined.specsRows;
      masterCount = combined.masterCount;
      specsCount = combined.specsCount;
      report = combined.report;
    } else {
      const stockFromSnapshot = needsStock
        ? await tryExportCsvFromSnapshot({
            scope: "stock",
            triggerSource: input.triggerSource,
          })
        : null;
      const offerFromSnapshot = needsOffer
        ? await tryExportCsvFromSnapshot({
            scope: "offer",
            triggerSource: input.triggerSource,
          })
        : null;

      // Serialize the export GETs (was Promise.all). Each export route runs heavy
      // chunked queries over the full catalog (NER ~1M). Running master+stock+offer+
      // specs concurrently starved the small Prisma pool (connection_limit) and
      // produced "Unable to start a transaction in the given time" at scale. One at
      // a time keeps each export within the pool budget; ticks are slower but reliable.
      const masterRes = needsMaster ? await runGalaxusExportGET(masterUrl) : null;
      const stockRes =
        needsStock && !stockFromSnapshot ? await runGalaxusExportGET(stockUrl) : null;
      const offerRes =
        needsOffer && !offerFromSnapshot ? await runGalaxusExportGET(offerUrl) : null;
      const specsRes = needsSpecs ? await runGalaxusExportGET(specsUrl) : null;

      if (masterRes && !masterRes.ok) {
        const body = await masterRes.text().catch(() => "");
        throw new Error(`Master export failed: ${masterRes.status} ${masterRes.statusText} ${body}`);
      }
      if (stockRes && !stockRes.ok) {
        const body = await stockRes.text().catch(() => "");
        throw new Error(`Stock export failed: ${stockRes.status} ${stockRes.statusText} ${body}`);
      }
      if (offerRes && !offerRes.ok) {
        const body = await offerRes.text().catch(() => "");
        throw new Error(`Offer export failed: ${offerRes.status} ${offerRes.statusText} ${body}`);
      }
      if (specsRes && !specsRes.ok) {
        const body = await specsRes.text().catch(() => "");
        throw new Error(`Specifications export failed: ${specsRes.status} ${specsRes.statusText} ${body}`);
      }

      [masterCsv, stockCsv, offerCsv, specsCsv] = await Promise.all([
        masterRes ? masterRes.text() : Promise.resolve(""),
        stockFromSnapshot
          ? Promise.resolve(stockFromSnapshot.csv)
          : stockRes
            ? stockRes.text()
            : Promise.resolve(""),
        offerFromSnapshot
          ? Promise.resolve(offerFromSnapshot.csv)
          : offerRes
            ? offerRes.text()
            : Promise.resolve(""),
        specsRes ? specsRes.text() : Promise.resolve(""),
      ]);

      masterCount = masterRes ? countCsvRows(masterCsv) : null;
      stockCount = stockFromSnapshot
        ? stockFromSnapshot.count
        : stockRes
          ? countCsvRows(stockCsv)
          : null;
      offerCount = offerFromSnapshot
        ? offerFromSnapshot.count
        : offerRes
          ? countCsvRows(offerCsv)
          : null;
      specsCount = specsRes ? countCsvRows(specsCsv) : null;

      const skipValidation = shouldSkipGalaxusFeedCheckAll({
        triggerSource: input.triggerSource,
        stockFromSnapshot: Boolean(stockFromSnapshot),
        offerFromSnapshot: Boolean(offerFromSnapshot),
        needsMaster,
        needsSpecs,
      });
      if (skipValidation) {
        console.info("[GALAXUS][FEEDS][UPLOAD] Skipping check-all", {
          triggerSource: input.triggerSource,
          stockFromSnapshot: Boolean(stockFromSnapshot),
          offerFromSnapshot: Boolean(offerFromSnapshot),
        });
      }
      const shouldRunValidation =
        !skipValidation && (needsMaster || needsStock || needsSpecs);
      const validationScope = needsStock
        ? "all"
        : needsMaster && needsSpecs
          ? "master-specs"
          : needsMaster
            ? "master"
            : "specs";
      const validationUrl = `${origin}/api/galaxus/export/check-all?${limit ? "limit=" + limit : "all=1"}${supplierParam}${limitParam}&scope=${validationScope}`;
      const validationRes = shouldRunValidation ? await runGalaxusExportGET(validationUrl).catch(() => null) : null;
      const validationData = validationRes ? await validationRes.json().catch(() => null) : null;
      report = validationData?.report ?? null;
    }

    const totalIssues =
      (report?.summary?.master?.totalIssues ?? 0) +
      (report?.summary?.stock?.totalIssues ?? 0) +
      (report?.summary?.specs?.totalIssues ?? 0);
    const criticalGtinIssues =
      useSinglePassMasterSpecs || needsMaster || needsStock || needsSpecs
        ? countCriticalGtinIssues(report)
        : 0;
    const blockedProviderKeys = collectCriticalGtinProviderKeys(report ?? {});
    const welPokemonOmitKeys = await loadWelCardOmitProviderKeys();
    for (const key of welPokemonOmitKeys) blockedProviderKeys.add(key);
    const stxGateOmitKeys = await loadStxFeedGateProviderKeys();
    for (const key of stxGateOmitKeys) blockedProviderKeys.add(key);
    // One barcode, one offer: a key carrying the barcode of our in-stock WHS_ row leaves the stock/price files.
    const warehouseDuplicateKeys = await loadWarehouseBarcodeDuplicateKeys([stockCsv, offerCsv]);
    if (warehouseDuplicateKeys.length > 0) {
      for (const key of warehouseDuplicateKeys) blockedProviderKeys.add(key);
      console.warn("[GALAXUS][FEEDS][UPLOAD] Left out keys whose barcode our warehouse row carries", {
        count: warehouseDuplicateKeys.length,
        sample: warehouseDuplicateKeys.slice(0, 10),
      });
    }
    const omittedByFeed: Record<string, number> = {};
    if (blockedProviderKeys.size > 0) {
      // Prefer row-level filter + Buffer re-serialize for master-specs (string filter OOMs).
      if (
        useSinglePassMasterSpecs &&
        masterRowsForFilter &&
        specsRowsForFilter &&
        masterHeaders &&
        specsHeaders
      ) {
        const filteredMaster = masterRowsForFilter.filter(
          (row) => !blockedProviderKeys.has(String(row.ProviderKey ?? "").trim())
        );
        const filteredSpecs = specsRowsForFilter.filter(
          (row) => !blockedProviderKeys.has(String(row.ProviderKey ?? "").trim())
        );
        omittedByFeed.master = masterRowsForFilter.length - filteredMaster.length;
        omittedByFeed.specs = specsRowsForFilter.length - filteredSpecs.length;
        // Keep filtered rows — serialized to disk below, not into a Buffer here.
        masterRowsForFilter = filteredMaster;
        specsRowsForFilter = filteredSpecs;
        masterCount = filteredMaster.length;
        specsCount = filteredSpecs.length;
      } else {
        if (typeof masterCsv === "string") {
          const masterFiltered = filterCsvByProviderKeys(masterCsv, blockedProviderKeys);
          masterCsv = masterFiltered.filteredCsv;
          omittedByFeed.master = masterFiltered.omittedRows;
        }
        const stockFiltered = filterCsvByProviderKeys(stockCsv, blockedProviderKeys);
        stockCsv = stockFiltered.filteredCsv;
        omittedByFeed.stock = stockFiltered.omittedRows;
        const offerFiltered = filterCsvByProviderKeys(offerCsv, blockedProviderKeys);
        offerCsv = offerFiltered.filteredCsv;
        omittedByFeed.offer = offerFiltered.omittedRows;
        if (typeof specsCsv === "string") {
          const specsFiltered = filterCsvByProviderKeys(specsCsv, blockedProviderKeys);
          specsCsv = specsFiltered.filteredCsv;
          omittedByFeed.specs = specsFiltered.omittedRows;
        }
        masterCount = masterCount != null ? Math.max(0, masterCount - (omittedByFeed.master ?? 0)) : null;
        stockCount = stockCount != null ? Math.max(0, stockCount - (omittedByFeed.stock ?? 0)) : null;
        offerCount = offerCount != null ? Math.max(0, offerCount - (omittedByFeed.offer ?? 0)) : null;
        specsCount = specsCount != null ? Math.max(0, specsCount - (omittedByFeed.specs ?? 0)) : null;
      }
      console.info("[GALAXUS][FEEDS][UPLOAD] Omitted blocked rows", {
        criticalGtinKeys: Array.from(blockedProviderKeys).filter(
          (key) => !welPokemonOmitKeys.has(key) && !stxGateOmitKeys.has(key)
        ).length,
        welPokemonKeys: welPokemonOmitKeys.size,
        stxGateKeys: stxGateOmitKeys.size,
        omittedByFeed,
      });
    }
    // Serialize master/specs straight to disk (byte-identical to toCsvBuffer, proven in
    // csv.test.ts) then drop the row arrays. Streaming means the 800MB+ CSV never lives
    // in the heap as a Buffer, and the row graph (663k product + 1.4M spec objects) is
    // freed before the SFTP upload — the two peaks that pushed RSS past the heap cap.
    if (
      useSinglePassMasterSpecs &&
      masterHeaders &&
      specsHeaders &&
      masterRowsForFilter &&
      specsRowsForFilter
    ) {
      const csvStreamStarted = Date.now();
      tmpFeedDir = await mkdtemp(join(tmpdir(), "galaxus-feed-"));
      const masterPath = join(tmpFeedDir, "ProductData.csv");
      const specsPath = join(tmpFeedDir, "SpecificationData.csv");
      masterStreamFile = { localPath: masterPath, ...(await streamCsvToFile(masterHeaders, masterRowsForFilter, masterPath)) };
      specsStreamFile = { localPath: specsPath, ...(await streamCsvToFile(specsHeaders, specsRowsForFilter, specsPath)) };
      console.info("[GALAXUS][FEEDS][UPLOAD] csv streamed to disk", {
        masterBytes: masterStreamFile.size,
        specsBytes: specsStreamFile.size,
        ms: Date.now() - csvStreamStarted,
      });
    }
    // Drop the in-memory row graphs before SFTP.
    masterRowsForFilter = null;
    specsRowsForFilter = null;
    const totalOmitted = Object.values(omittedByFeed).reduce((sum, value) => sum + value, 0);
    if (
      (useSinglePassMasterSpecs || needsMaster || needsStock || needsSpecs) &&
      !force &&
      totalIssues > 0 &&
      totalOmitted === 0 &&
      criticalGtinIssues === 0
    ) {
      const blockedManifests: Array<{
        exportType: string;
        csv?: string | Buffer;
        streamFile?: StreamFile;
        count: number;
      }> = [];
      if (needsMaster && (masterStreamFile || masterCsv)) {
        blockedManifests.push({
          exportType: "master",
          csv: masterStreamFile ? undefined : masterCsv,
          streamFile: masterStreamFile ?? undefined,
          count: masterCount ?? 0,
        });
      }
      if (needsStock && stockCsv) {
        blockedManifests.push({
          exportType: "stock",
          csv: stockCsv,
          count: stockCount ?? 0,
        });
      }
      if (needsOffer && offerCsv) {
        blockedManifests.push({
          exportType: "offer",
          csv: offerCsv,
          count: offerCount ?? 0,
        });
      }
    if (needsSpecs && (specsStreamFile || specsCsv)) {
      blockedManifests.push({
        exportType: "specs",
        csv: specsStreamFile ? undefined : specsCsv,
        streamFile: specsStreamFile ?? undefined,
        count: specsCount ?? 0,
      });
    }
      for (const entry of blockedManifests) {
        await (prisma as any).galaxusExportManifest.create({
          data: {
            runId,
            exportType: entry.exportType,
            supplierKeys: entry.streamFile
              ? entry.streamFile.supplierKeys
              : extractSupplierKeysFromCsv(entry.csv ?? ""),
            productCount: entry.count ?? 0,
            checksum: entry.streamFile ? entry.streamFile.sha256 : hashContent(entry.csv ?? ""),
            storagePointer: null,
            destination: null,
            uploadStatus: "blocked",
            responseJson: {
              error: "validation_failed",
              criticalGtinIssues,
              omittedByFeed,
              blockedProviderKeys: Array.from(blockedProviderKeys),
            },
            validationIssuesJson: report ?? undefined,
          },
        });
      }
      if (auditId) {
        await (prisma as any).galaxusJobRun.update({
          where: { id: auditId },
          data: {
            finishedAt: new Date(),
            success: false,
            errorMessage: "Validation failed",
            resultJson: { validation: report, criticalGtinIssues, omittedByFeed },
          },
        });
      }
      return {
        ok: false,
        status: 409,
        runId,
        error: "Validation failed. Fix remaining issues or pass force=1.",
        report,
        criticalGtinIssues,
        omittedByFeed,
        blockedProviderKeys: Array.from(blockedProviderKeys),
      };
    }
    // Stock and offer exports each apply their own skip rules (offer drops rows
    // with invalid price, stock keeps QuantityOnStock=0 delist rows), so offer is
    // naturally a subset of stock. Never shrink stock to match offer — that made
    // stock-only uploads (~1.2M) and stock-price uploads (~0.5M) look like the
    // assortment was oscillating (Tali 2026-10-27). Trim orphan offer rows only.
    const parityDrops = { fromStock: [] as string[], fromOffer: [] as string[] };
    if (needsStock && needsOffer && stockCsv && offerCsv) {
      const stockKeys = collectProviderKeysFromCsv(stockCsv);
      const offerKeys = collectProviderKeysFromCsv(offerCsv);
      for (const key of offerKeys) if (!stockKeys.has(key)) parityDrops.fromOffer.push(key);

      if (parityDrops.fromOffer.length > 0) {
        const offerReconciled = keepCsvRowsByProviderKey(offerCsv, stockKeys);
        offerCsv = offerReconciled.csv;
        offerCount = offerReconciled.kept;
        console.warn("[GALAXUS][FEEDS][UPLOAD] Trimmed offer rows missing from stock", {
          stockProviderKeys: stockKeys.size,
          droppedFromOffer: parityDrops.fromOffer.length,
          sampleDroppedFromOffer: parityDrops.fromOffer.slice(0, 10),
        });
      }
      stockCount = stockKeys.size;
    }
    // Master/specs are catalog-oriented and can have more rows than stock/offer.

    // Hard safety: never upload empty feeds to Galaxus.
    // Empty files silently delist / break assortment state on partner side.
    const emptyFeeds: string[] = [];
    if (needsMaster && (masterCount ?? 0) <= 0) emptyFeeds.push("master");
    if (needsStock && (stockCount ?? 0) <= 0) emptyFeeds.push("stock");
    if (needsOffer && (offerCount ?? 0) <= 0) emptyFeeds.push("offer");
    if (needsSpecs && (specsCount ?? 0) <= 0) emptyFeeds.push("specs");
    if (emptyFeeds.length > 0) {
      const error = `Refusing upload: empty feed(s): ${emptyFeeds.join(", ")}`;
      if (auditId) {
        await (prisma as any).galaxusJobRun.update({
          where: { id: auditId },
          data: {
            finishedAt: new Date(),
            success: false,
            errorMessage: error,
            resultJson: {
              emptyFeeds,
              counts: { master: masterCount, stock: stockCount, offer: offerCount, specs: specsCount },
              omittedByFeed,
              blockedProviderKeys: Array.from(blockedProviderKeys),
            },
          },
        });
      }
      return {
        ok: false,
        status: 409,
        runId,
        error,
        emptyFeeds,
        counts: { master: masterCount, stock: stockCount, offer: offerCount, specs: specsCount },
      };
    }

    const masterName = buildFeedFilename("product", providerName, assortmentFile);
    const stockName = buildFeedFilename("stock", providerName, assortmentFile);
    const offerName = buildFeedFilename("price", providerName, assortmentFile);
    const specsName = buildFeedFilename("specifications", providerName, assortmentFile);

    const uploads: UploadedFile[] = [];

    // Skip-unchanged (#1): Galaxus silently drops a byte-identical re-upload, so don't
    // waste the SFTP transfer on a feed we already pushed. Compare each file's sha256 to
    // the last manifest for the same path. Stock and offer upload independently so a
    // price-only change does not rewrite the stock file (stable position count).
    // Fail-safe: a null last-checksum (first run / lookup error) forces an upload.
    const feedsBase = GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "");
    const masterSha = needsMaster ? (masterStreamFile?.sha256 ?? hashContent(masterCsv)) : null;
    const stockSha = needsStock ? hashContent(stockCsv) : null;
    const offerSha = needsOffer ? hashContent(offerCsv) : null;
    const specsSha = needsSpecs ? (specsStreamFile?.sha256 ?? hashContent(specsCsv)) : null;
    const [lastMasterSha, lastStockSha, lastOfferSha, lastSpecsSha] = await Promise.all([
      needsMaster ? lastPushedChecksum("master", `${feedsBase}/${masterName}`) : Promise.resolve(null),
      needsStock ? lastPushedChecksum("stock", `${feedsBase}/${stockName}`) : Promise.resolve(null),
      needsOffer ? lastPushedChecksum("offer", `${feedsBase}/${offerName}`) : Promise.resolve(null),
      needsSpecs ? lastPushedChecksum("specs", `${feedsBase}/${specsName}`) : Promise.resolve(null),
    ]);
    const pushMaster = needsMaster && masterSha !== lastMasterSha;
    const pushStock = needsStock && stockSha !== lastStockSha;
    const pushOffer = needsOffer && offerSha !== lastOfferSha;
    const pushSpecs = needsSpecs && specsSha !== lastSpecsSha;
    const anyUpload = pushMaster || pushStock || pushOffer || pushSpecs;
    const skippedUnchanged = [
      needsMaster && !pushMaster ? "master" : null,
      needsStock && !pushStock ? "stock" : null,
      needsOffer && !pushOffer ? "offer" : null,
      needsSpecs && !pushSpecs ? "specs" : null,
    ].filter(Boolean);
    if (skippedUnchanged.length > 0) {
      console.info("[GALAXUS][FEEDS][UPLOAD] skip unchanged feeds (sha256 == last push)", {
        runId,
        skipped: skippedUnchanged,
      });
    }

    const manifestEntries: Array<{
      exportType: string;
      csv?: string | Buffer;
      sha256?: string;
      supplierKeys?: string[];
      count: number | null;
      name: string;
      path: string;
      size: number;
    }> = [];

    if (anyUpload) await withSftp(
      {
        host: GALAXUS_SFTP_HOST,
        port: GALAXUS_SFTP_PORT,
        username: GALAXUS_SFTP_USER,
        password: GALAXUS_SFTP_PASSWORD,
      },
      async (client) => {
        const sftpStarted = Date.now();
        // One SFTP client — ops must stay sequential (ssh2-sftp is not concurrent-safe).
        if (pushMaster) {
          if (masterStreamFile) {
            await uploadLocalFileTempThenRename(
              client,
              GALAXUS_SFTP_FEEDS_DIR,
              masterName,
              masterStreamFile.localPath
            );
          } else {
            await uploadTempThenRename(client, GALAXUS_SFTP_FEEDS_DIR, masterName, masterCsv);
          }
          const masterSize = masterStreamFile ? masterStreamFile.size : csvByteLength(masterCsv);
          uploads.push({
            name: masterName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${masterName}`,
            size: masterSize,
          });
          manifestEntries.push({
            exportType: "master",
            csv: masterStreamFile ? undefined : masterCsv,
            sha256: masterStreamFile?.sha256,
            supplierKeys: masterStreamFile?.supplierKeys,
            count: masterCount ?? null,
            name: masterName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${masterName}`,
            size: masterSize,
          });
          console.info("[GALAXUS][FEEDS][UPLOAD] sftp master done", {
            bytes: masterSize,
            ms: Date.now() - sftpStarted,
          });
        }

        if (pushStock) {
          await uploadTempThenRename(client, GALAXUS_SFTP_FEEDS_DIR, stockName, stockCsv);
          uploads.push({
            name: stockName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${stockName}`,
            size: Buffer.byteLength(stockCsv),
          });
          manifestEntries.push({
            exportType: "stock",
            csv: stockCsv,
            count: stockCount ?? null,
            name: stockName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${stockName}`,
            size: Buffer.byteLength(stockCsv),
          });
        }
        if (pushOffer) {
          await uploadTempThenRename(client, GALAXUS_SFTP_FEEDS_DIR, offerName, offerCsv);
          uploads.push({
            name: offerName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${offerName}`,
            size: Buffer.byteLength(offerCsv),
          });
          manifestEntries.push({
            exportType: "offer",
            csv: offerCsv,
            count: offerCount ?? null,
            name: offerName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${offerName}`,
            size: Buffer.byteLength(offerCsv),
          });
        }
        if (pushSpecs) {
          const specsUploadStarted = Date.now();
          if (specsStreamFile) {
            await uploadLocalFileTempThenRename(
              client,
              GALAXUS_SFTP_FEEDS_DIR,
              specsName,
              specsStreamFile.localPath
            );
          } else {
            await uploadTempThenRename(client, GALAXUS_SFTP_FEEDS_DIR, specsName, specsCsv);
          }
          const specsSize = specsStreamFile ? specsStreamFile.size : csvByteLength(specsCsv);
          uploads.push({
            name: specsName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${specsName}`,
            size: specsSize,
          });
          manifestEntries.push({
            exportType: "specs",
            csv: specsStreamFile ? undefined : specsCsv,
            sha256: specsStreamFile?.sha256,
            supplierKeys: specsStreamFile?.supplierKeys,
            count: specsCount ?? null,
            name: specsName,
            path: `${GALAXUS_SFTP_FEEDS_DIR.replace(/\/$/, "")}/${specsName}`,
            size: specsSize,
          });
          console.info("[GALAXUS][FEEDS][UPLOAD] sftp specs done", {
            bytes: specsSize,
            ms: Date.now() - specsUploadStarted,
          });
        }
        console.info("[GALAXUS][FEEDS][UPLOAD] sftp all done", { ms: Date.now() - sftpStarted });
      },
      { timeoutMs: GALAXUS_SFTP_FEED_UPLOAD_TIMEOUT_MS }
    );

    // After SFTP closes: mirror stock qty into CLS so sticky lastPushedStock>0 clears.
    if (pushStock && stockCsv) {
      try {
        const synced = await syncGalaxusListingStockFromCsv(stockCsv);
        console.info("[GALAXUS][FEEDS][UPLOAD] synced ChannelListingState stock", synced);
      } catch (err: any) {
        console.warn(
          "[GALAXUS][FEEDS][UPLOAD] ChannelListingState stock sync failed (non-fatal)",
          err?.message ?? err
        );
      }
    }

    const destination = `sftp://${GALAXUS_SFTP_HOST}:${GALAXUS_SFTP_PORT}${GALAXUS_SFTP_FEEDS_DIR}`;
    for (const entry of manifestEntries) {
      await (prisma as any).galaxusExportManifest.create({
        data: {
          runId,
          exportType: entry.exportType,
          supplierKeys: entry.supplierKeys ?? extractSupplierKeysFromCsv(entry.csv ?? ""),
          productCount: entry.count ?? 0,
          checksum: entry.sha256 ?? hashContent(entry.csv ?? ""),
          storagePointer: entry.path,
          destination,
          uploadStatus: "uploaded",
          responseJson: { filename: entry.name, size: entry.size, omittedRows: omittedByFeed[entry.exportType] ?? 0 },
          validationIssuesJson: report ?? undefined,
        },
      });
    }

    const isLocal =
      !GALAXUS_SFTP_HOST ||
      GALAXUS_SFTP_HOST === "localhost" ||
      GALAXUS_SFTP_HOST === "127.0.0.1" ||
      GALAXUS_SFTP_HOST.startsWith("192.168.");
    const payload = {
      ok: true,
      type,
      limit,
      runId,
      sftpHost: GALAXUS_SFTP_HOST,
      sftpPort: GALAXUS_SFTP_PORT,
      supplierId: GALAXUS_SUPPLIER_ID,
      inDir: GALAXUS_SFTP_IN_DIR,
      outDir: GALAXUS_SFTP_OUT_DIR,
      feedsDir: GALAXUS_SFTP_FEEDS_DIR,
      uploaded: uploads,
      isRealGalaxus: GALAXUS_SFTP_HOST === "ftp.digitecgalaxus.ch",
      warning: isLocal
        ? "Uploaded to LOCAL SFTP. Galaxus staff cannot see these files."
        : null,
      counts: {
        master: masterCount,
        stock: stockCount,
        offer: offerCount,
        specs: specsCount,
      },
      omittedByFeed,
      blockedProviderKeys: Array.from(blockedProviderKeys),
      parityDrops: {
        fromStock: parityDrops.fromStock.length,
        fromOffer: parityDrops.fromOffer.length,
        sampleFromStock: parityDrops.fromStock.slice(0, 20),
        sampleFromOffer: parityDrops.fromOffer.slice(0, 20),
      },
      validation: report ?? null,
    };
    if (auditId) {
      await (prisma as any).galaxusJobRun.update({
        where: { id: auditId },
        data: {
          finishedAt: new Date(),
          success: true,
          resultJson: payload,
        },
      });
    }
    return { ...payload, status: 200 };
  } catch (error: any) {
    console.error("[GALAXUS][FEEDS][UPLOAD] Failed:", error);
    if (auditId) {
      await (prisma as any).galaxusJobRun.update({
        where: { id: auditId },
        data: {
          finishedAt: new Date(),
          success: false,
          errorMessage: error?.message ?? "Upload failed.",
        },
      });
    }
    return {
      ok: false,
      status: 500,
      runId,
      error: error?.message ?? "Upload failed.",
    };
  } finally {
    if (tmpFeedDir) {
      await rm(tmpFeedDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
