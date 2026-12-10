/**
 * Idempotent import of a Partner Portal AssortmentErrors xlsx into
 * GalaxusPortalReport / GalaxusPortalError. Writes ONLY those two tables.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { parseAssortmentErrorsXlsx, reportDateFromFileName, type PortalErrorRow } from "./parseAssortmentErrors";
import { ReportAggregator, diffProviderKeys, type KeyDelta, type ReportSummary } from "./reportStats";

export type ReportSource = "UPLOAD" | "FOLDER" | "DOWNLOAD";

export async function sha256OfFile(filePath: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export type StoredReportSummary = ReportSummary & {
  fileName: string;
  sheet: string;
  missingFields: string[];
  skippedRows: number;
  summarySheet: { sheet: string; rows: string[][] } | null;
  delta: (KeyDelta & { previousReportId: string; previousReportDate: string | null }) | null;
  deltaSkippedReason?: string;
};

export type ImportOutcome =
  | { status: "exists"; reportId: string; fileName: string; sha256: string }
  | {
      status: "imported";
      reportId: string;
      fileName: string;
      sha256: string;
      reportDate: Date | null;
      rowCount: number;
      rowsStored: boolean;
      summary: StoredReportSummary;
      /** ProviderKey -> distinct error codes (only when `collectKeyCodes`) */
      keyCodes: Map<string, string[]> | null;
      providerKeys: ReadonlySet<string>;
    };

export type ImportOptions = {
  source: ReportSource;
  /** store GalaxusPortalError rows (false: summary only, `rowsStored=false`) */
  storeRows: boolean;
  /** previous report's ProviderKeys when known in memory (folder mode, rows not stored) */
  previous?: { reportId: string; reportDate: Date | null; keys: ReadonlySet<string> } | null;
  /** keep ProviderKey -> codes in memory for the cross-check */
  collectKeyCodes?: boolean;
  batchSize?: number;
  log?: (msg: string) => void;
};

const COLS = [
  "reportId",
  "providerKey",
  "gtin",
  "supplierKey",
  "productName",
  "errorTitle",
  "errorCode",
  "actionType",
  "feedField",
  "errorValue",
  "description",
  "failureDate",
  "suggestedOrder",
] as const;

async function loadPreviousKeysFromDb(
  prisma: PrismaClient,
  reportDate: Date | null
): Promise<{ reportId: string; reportDate: Date | null; keys: Set<string> } | { reason: string }> {
  const prev = await prisma.galaxusPortalReport.findFirst({
    where: reportDate ? { reportDate: { lt: reportDate } } : {},
    orderBy: { reportDate: "desc" },
  });
  if (!prev) return { reason: "no previous report" };
  if (!prev.rowsStored) return { reason: `previous report ${prev.fileName} has no stored rows` };
  const rows = await prisma.$queryRaw<Array<{ k: string }>>`
    SELECT DISTINCT "providerKey" AS k FROM "GalaxusPortalError" WHERE "reportId" = ${prev.id}`;
  return { reportId: prev.id, reportDate: prev.reportDate, keys: new Set(rows.map((r) => r.k)) };
}

export async function importAssortmentErrorsFile(
  prisma: PrismaClient,
  filePath: string,
  opts: ImportOptions
): Promise<ImportOutcome> {
  const fileName = basename(filePath);
  const sha256 = await sha256OfFile(filePath);
  const existing = await prisma.galaxusPortalReport.findUnique({ where: { sha256 }, select: { id: true } });
  if (existing) return { status: "exists", reportId: existing.id, fileName, sha256 };

  const reportId = randomUUID();
  const fileDate = reportDateFromFileName(fileName);
  // Create first (rowCount 0) so rows can reference it; rolled back (deleted) on failure.
  await prisma.galaxusPortalReport.create({
    data: {
      id: reportId,
      source: opts.source,
      fileName,
      sha256,
      rowCount: 0,
      rowsStored: opts.storeRows,
      reportDate: fileDate,
    },
  });

  const agg = new ReportAggregator();
  const canonicalDesc = new Map<string, string>();
  const keyCodes = opts.collectKeyCodes ? new Map<string, string[]>() : null;
  const batchSize = opts.batchSize ?? 2000;
  let batch: Array<Record<(typeof COLS)[number], unknown>> = [];
  const flush = async () => {
    if (!batch.length) return;
    const data = batch;
    batch = [];
    await prisma.galaxusPortalError.createMany({ data: data as never });
  };

  try {
    const parsed = await parseAssortmentErrorsXlsx(filePath, {
      onRow: async (row: PortalErrorRow) => {
        agg.add(row);
        if (keyCodes) {
          const arr = keyCodes.get(row.providerKey);
          if (!arr) keyCodes.set(row.providerKey, [row.errorCode]);
          else if (!arr.includes(row.errorCode)) arr.push(row.errorCode);
        }
        if (!opts.storeRows) return;
        let description: string | null = row.description;
        if (description) {
          const canon = canonicalDesc.get(row.errorTitle);
          if (canon === undefined) {
            canonicalDesc.set(row.errorTitle, description);
            description = null;
          } else if (canon === description) description = null;
        }
        batch.push({
          reportId,
          providerKey: row.providerKey,
          gtin: row.gtin,
          supplierKey: row.supplierKey,
          productName: row.productName,
          errorTitle: row.errorTitle,
          errorCode: row.errorCode,
          actionType: row.actionType,
          feedField: row.feedField,
          errorValue: row.errorValue,
          description,
          failureDate: row.failureDate,
          suggestedOrder: row.suggestedOrder,
        });
        if (batch.length >= batchSize) await flush();
      },
    });
    await flush();

    const reportDate = parsed.maxLastUpdated ?? fileDate;
    const summary = agg.summary();

    // delta vs previous report
    let delta: StoredReportSummary["delta"] = null;
    let deltaSkippedReason: string | undefined;
    let prev = opts.previous ?? null;
    if (!prev) {
      const found = await loadPreviousKeysFromDb(prisma, reportDate);
      if ("reason" in found) deltaSkippedReason = found.reason;
      else prev = found;
    }
    if (prev) {
      delta = {
        ...diffProviderKeys(prev.keys, agg.providerKeys()),
        previousReportId: prev.reportId,
        previousReportDate: prev.reportDate ? prev.reportDate.toISOString() : null,
      };
    }

    const stored: StoredReportSummary = {
      ...summary,
      fileName,
      sheet: parsed.sheetName,
      missingFields: parsed.missingFields,
      skippedRows: parsed.skippedRows,
      summarySheet: parsed.summary,
      delta,
      ...(deltaSkippedReason ? { deltaSkippedReason } : {}),
    };
    await prisma.galaxusPortalReport.update({
      where: { id: reportId },
      data: { rowCount: parsed.rowCount, reportDate, summaryJson: stored as never },
    });
    opts.log?.(`imported ${fileName}: ${parsed.rowCount} rows, rowsStored=${opts.storeRows}`);
    return {
      status: "imported",
      reportId,
      fileName,
      sha256,
      reportDate,
      rowCount: parsed.rowCount,
      rowsStored: opts.storeRows,
      summary: stored,
      keyCodes,
      providerKeys: agg.providerKeys(),
    };
  } catch (err) {
    await prisma.galaxusPortalReport.delete({ where: { id: reportId } }).catch(() => undefined);
    throw err;
  }
}

/** Retention: drop error rows of all but the `keep` most recent reports (summary stays). */
export async function pruneOldReportRows(
  prisma: PrismaClient,
  keep: number
): Promise<{ prunedReports: string[]; deletedRows: number }> {
  const reports = await prisma.galaxusPortalReport.findMany({
    where: { rowsStored: true },
    orderBy: { reportDate: "desc" },
    select: { id: true, fileName: true },
  });
  const old = reports.slice(Math.max(0, keep));
  let deletedRows = 0;
  for (const r of old) {
    const res = await prisma.galaxusPortalError.deleteMany({ where: { reportId: r.id } });
    deletedRows += res.count;
    await prisma.galaxusPortalReport.update({ where: { id: r.id }, data: { rowsStored: false } });
  }
  return { prunedReports: old.map((r) => r.fileName), deletedRows };
}

/** ProviderKey -> distinct codes for a stored report (for the cross-check). */
export async function loadKeyCodesFromDb(prisma: PrismaClient, reportId: string): Promise<Map<string, string[]>> {
  const rows = await prisma.$queryRaw<Array<{ k: string; codes: string[] }>>`
    SELECT "providerKey" AS k, array_agg(DISTINCT "errorCode") AS codes
    FROM "GalaxusPortalError" WHERE "reportId" = ${reportId} GROUP BY "providerKey"`;
  return new Map(rows.map((r) => [r.k, r.codes]));
}
