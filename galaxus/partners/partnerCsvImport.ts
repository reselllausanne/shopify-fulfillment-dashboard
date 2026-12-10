import path from "path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { parseCsv } from "@/app/lib/csv";
import { normalizeSize, normalizeSku, parsePriceSafe, validateGtin } from "@/app/lib/normalize";
import { buildDuplicateKey, buildSupplierVariantId, computeLastRowByKey } from "@/app/lib/partnerImport";
import { assertMappingIntegrity, buildProviderKey, normalizeProviderKey } from "@/galaxus/supplier/providerKey";
import {
  bulkUpsertSupplierVariantsPartnerImport,
  bulkUpsertVariantMappings,
  bulkUpdateSupplierVariants,
  bulkTouchSupplierVariantsLastSync,
  chunkArray,
  remapRowsToExistingProviderKeyGtin,
} from "@/galaxus/jobs/bulkSql";
import { requestFeedPush } from "@/galaxus/ops/feedPipelineCore";
import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { enqueueJob } from "@/galaxus/jobs/queue";
import { startFeedSnapshotRebuildAsync } from "@/galaxus/exports/feedSnapshot";
import {
  decidePartnerImportSnapshotRebuild,
  partnerImportWriteBatches,
} from "@/galaxus/partners/partnerImportSnapshot";

const REQUIRED_HEADERS = ["providerKey", "sku", "size", "rawStock", "price"];

/**
 * Read-only `findMany` lookups (existing rows, remap backfill, mapping presence, gtin resolution)
 * run once per chunk over the whole import — for NER's ~1.6M-row re-import that was ~13k chunks of
 * 500, and the 4h runtime was mostly per-chunk Supabase round-trip latency. Reads can't hit the
 * "one bad row kills the batch" hazard that forced the write batches small, so we page them far
 * bigger. Write batch sizes below stay at their tuned values. Tunable without a deploy.
 */
const PARTNER_READ_CHUNK = Math.max(Number(process.env.GALAXUS_PARTNER_READ_CHUNK ?? 4000) || 0, 500);

const PARTNER_PENDING_STATUSES = ["PENDING_ENRICH", "PENDING_GTIN", "AMBIGUOUS_GTIN"] as const;

function httpsPrimaryImageUrl(url: string | null | undefined): string | null {
  const t = (url ?? "").trim();
  return /^https:\/\//i.test(t) ? t : null;
}

type ValidImportRow = {
  rowNum: number;
  supplierVariantId: string;
  providerKeyValue: string;
  normalizedSku: string;
  normalizedSize: string;
  sizeRaw: string;
  stock: number;
  price: number;
  productName?: string | null;
  brand?: string | null;
  imageUrl?: string | null;
  /** Galaxus master / listing gating; filled from `image` when it is https, or from explicit columns. */
  hostedImageUrl?: string | null;
  gtinProvided?: string | null;
  /** Optional; same names as DB columns — feeds Decathlon/Galaxus when KickDB is absent. */
  supplierGender?: string | null;
  supplierColorway?: string | null;
};

export type PartnerCsvImportRowOutcome = {
  row: number;
  status:
    | "RESOLVED"
    | "PENDING_GTIN"
    | "AMBIGUOUS_GTIN"
    | "PENDING_ENRICH"
    | "ERROR"
    | "DUPLICATE_IGNORED"
    | "DRY_RUN";
  gtin?: string | null;
  gtinCandidates?: string[];
  error?: string;
  warning?: string;
};

export type PartnerCsvImportContext = {
  partnerId: string;
  /** When null (dry run), no PartnerUpload row is touched */
  uploadId: string | null;
  dryRun: boolean;
  /** Base URL for feed push (e.g. https://example.com) */
  origin: string | null;
};

export type PartnerCsvImportResult = {
  uploadId: string | null;
  enrichJobId: string | null;
  importedRows: number;
  newRows: number;
  errorRows: number;
  errors: Array<{ row: number; field: string; message: string }>;
  rows: PartnerCsvImportRowOutcome[];
  dryRun: boolean;
  removedMissing: number;
  removeSkipped: boolean;
};

export function partnerCsvQueueFilePath(uploadId: string): string {
  return path.join(process.cwd(), ".data", "partner-upload-queue", `${uploadId}.csv`);
}

export async function runPartnerCsvImport(
  csvText: string,
  ctx: PartnerCsvImportContext
): Promise<PartnerCsvImportResult> {
  const prismaAny = prisma as any;
  const upload =
    ctx.dryRun || !ctx.uploadId
      ? null
      : await prismaAny.partnerUpload.findFirst({
          where: { id: ctx.uploadId, partnerId: ctx.partnerId },
        });
  if (!ctx.dryRun && ctx.uploadId && !upload) {
    throw new Error("Upload not found or access denied");
  }

  const rows = parseCsv(csvText);
  if (!rows.length) {
    throw new Error("CSV is empty");
  }

  const headers = rows[0].map((value) => value.trim());
  const headerMap = new Map(headers.map((value, index) => [value, index]));
  const normalizeHeader = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, "");
  const headerMapNormalized = new Map(
    headers.map((value, index) => [normalizeHeader(value), index])
  );
  const hasHeader = (header: string) =>
    headerMap.has(header) || headerMapNormalized.has(normalizeHeader(header));
  const missingHeaders = REQUIRED_HEADERS.filter((header) => !hasHeader(header));
  if (missingHeaders.length) {
    throw new Error(`Missing headers: ${missingHeaders.join(", ")}`);
  }

  const dryRun = ctx.dryRun;
  const errors: Array<{ row: number; field: string; message: string }> = [];
  const rowOutcomes: PartnerCsvImportRowOutcome[] = [];
  let importedRows = 0;
  let newRows = 0;
  let enrichJobId: string | null = null;
  const partner = await prismaAny.partner.findUnique({
    where: { id: ctx.partnerId },
  });
  if (!partner) {
    throw new Error("Partner not found.");
  }
  const partnerKey = normalizeProviderKey(partner.key);
  const cleanPartnerKey = partnerKey ? partnerKey.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : null;
  const seenSupplierVariantIds = new Set<string>();

  const lastRowByKey = computeLastRowByKey(rows, headerMap);
  const validImports: ValidImportRow[] = [];

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const read = (header: string) => {
      const idx =
        headerMap.get(header) ??
        headerMapNormalized.get(normalizeHeader(header)) ??
        -1;
      return row[idx]?.trim() ?? "";
    };
    const readAny = (headers: string[]) => {
      for (const header of headers) {
        const value = read(header);
        if (value) return value;
      }
      return "";
    };
    const readByPredicate = (predicate: (normalizedHeader: string) => boolean) => {
      for (const [normalized, index] of headerMapNormalized.entries()) {
        if (!predicate(normalized)) continue;
        const value = row[index]?.trim() ?? "";
        if (value) return value;
      }
      return "";
    };

    const providerKeyRaw = read("providerKey");
    const skuRaw = read("sku");
    const sizeRaw = read("size");
    const stockRaw = read("rawStock");
    const priceRaw = read("price");
    const gtinRaw = readAny(["gtin", "ean", "barcode", "gtin14", "gtin13", "upc"]);
    const productNameRaw = readAny([
      "productName",
      "product_name",
      "name",
      "title",
      "product",
    ]);
    const brandRaw = readAny([
      "brand",
      "brandName",
      "brand_name",
      "brand name",
    ]);
    const imageRaw = readAny([
      "image",
      "imageUrl",
      "image_url",
      "image url",
      "imageLink",
      "image_link",
    ]);
    const hostedImageRaw = readAny([
      "hostedImageUrl",
      "hosted_image_url",
      "hosted image url",
      "primaryImageUrl",
      "primary_image_url",
    ]);
    const supplierGenderRaw =
      readAny(["supplierGender", "gender", "sex"]) ||
      readByPredicate((normalized) => normalized.includes("gender"));
    const supplierColorwayRaw =
      readAny([
        "supplierColorway",
        "colorway",
        "colourway",
        "color",
        "colour",
      ]) ||
      readByPredicate(
        (normalized) =>
          normalized.includes("colorway") ||
          normalized.includes("colourway") ||
          (normalized.includes("color") && normalized.includes("supplier")) ||
          (normalized.includes("colour") && normalized.includes("supplier"))
      );
    const rowErrors: Array<{ field: string; message: string }> = [];

    const dupeKey = buildDuplicateKey(providerKeyRaw, skuRaw, sizeRaw);
    if (dupeKey) {
      if (lastRowByKey.get(dupeKey) !== i) {
        rowOutcomes.push({
          row: i + 1,
          status: "DUPLICATE_IGNORED",
          warning: "Duplicate row, last occurrence wins",
        });
        continue;
      }
    }

    const providerKey = normalizeProviderKey(providerKeyRaw);
    if (!providerKey) {
      rowErrors.push({ field: "providerKey", message: "Must be 3 uppercase letters" });
    }
    if (providerKey && partnerKey && providerKey !== partnerKey) {
      rowErrors.push({
        field: "providerKey",
        message: `Provider key must be ${partnerKey}`,
      });
    }

    const sku = normalizeSku(skuRaw);
    if (!sku) rowErrors.push({ field: "sku", message: "Required" });
    const sizeNormalized = normalizeSize(sizeRaw);
    if (!sizeRaw || !sizeNormalized) rowErrors.push({ field: "size", message: "Required" });

    const stockValue = stockRaw.replace(/\u00A0/g, " ").trim();
    if (!/^\d+$/.test(stockValue)) {
      rowErrors.push({ field: "rawStock", message: "Invalid number" });
    }
    const stock = Number.parseInt(stockValue, 10);
    const price = parsePriceSafe(priceRaw);
    if (price === null) {
      rowErrors.push({ field: "price", message: "Invalid number" });
    }
    const gtinProvided = gtinRaw ? (validateGtin(gtinRaw) ? gtinRaw : null) : null;
    if (gtinRaw && !gtinProvided) {
      rowErrors.push({ field: "gtin", message: "Invalid GTIN" });
    }
    const productName = productNameRaw ? productNameRaw.trim() : null;
    const brand = brandRaw ? brandRaw.trim() : null;
    const imageUrl = imageRaw ? imageRaw.trim() : null;
    const hostedImageExplicit = hostedImageRaw ? hostedImageRaw.trim() : null;
    const hostedImageUrl =
      httpsPrimaryImageUrl(hostedImageExplicit) ?? httpsPrimaryImageUrl(imageUrl);
    const supplierGender = supplierGenderRaw ? supplierGenderRaw.trim() : null;
    const supplierColorway = supplierColorwayRaw ? supplierColorwayRaw.trim() : null;

    if (rowErrors.length > 0) {
      rowErrors.forEach((err) => errors.push({ row: i + 1, ...err }));
      rowOutcomes.push({
        row: i + 1,
        status: "ERROR",
        error: rowErrors.map((item) => `${item.field}: ${item.message}`).join("; "),
      });
      continue;
    }

    const rowPrice = price!;

    if (dryRun) {
      rowOutcomes.push({ row: i + 1, status: "DRY_RUN" });
      importedRows += 1;
      continue;
    }

    const providerKeyValue = providerKey!;
    const normalizedSku = sku!;
    const normalizedSize = sizeNormalized!;
    let supplierVariantId: string;
    try {
      supplierVariantId = buildSupplierVariantId(providerKeyValue, normalizedSku, normalizedSize);
    } catch {
      rowOutcomes.push({ row: i + 1, status: "ERROR", error: "Invalid providerKey for variant id" });
      continue;
    }
    seenSupplierVariantIds.add(supplierVariantId);
    validImports.push({
      rowNum: i + 1,
      supplierVariantId,
      providerKeyValue,
      normalizedSku,
      normalizedSize,
      sizeRaw,
      stock,
      price: rowPrice,
      productName,
      brand,
      imageUrl,
      hostedImageUrl,
      gtinProvided,
      supplierGender,
      supplierColorway,
    });
  }

  if (!dryRun && validImports.length > 0) {
    const now = new Date();
    const uniqueIds = [...new Set(validImports.map((v) => v.supplierVariantId))];
    const existingById = new Map<
      string,
      {
        gtin: string | null;
        providerKey: string | null;
        price: number | null;
        stock: number | null;
        sizeRaw: string | null;
        sizeNormalized: string | null;
        supplierSku: string | null;
      }
    >();
    for (const batch of chunkArray(uniqueIds, PARTNER_READ_CHUNK)) {
      const found = await prismaAny.supplierVariant.findMany({
        where: { supplierVariantId: { in: batch } },
        select: {
          supplierVariantId: true,
          gtin: true,
          providerKey: true,
          price: true,
          stock: true,
          sizeRaw: true,
          sizeNormalized: true,
          supplierSku: true,
        },
      });
      for (const r of found) {
        existingById.set(r.supplierVariantId, {
          gtin: r.gtin ?? null,
          providerKey: r.providerKey ?? null,
          price: r.price ?? null,
          stock: r.stock ?? null,
          sizeRaw: r.sizeRaw ?? null,
          sizeNormalized: r.sizeNormalized ?? null,
          supplierSku: r.supplierSku ?? null,
        });
      }
    }

    const pendingRows = await prismaAny.partnerUploadRow.findMany({
      where: {
        partnerId: ctx.partnerId,
        status: { in: [...PARTNER_PENDING_STATUSES] },
      },
      orderBy: { updatedAt: "desc" },
    });
    const pendingByTriple = new Map<string, { id: string }>();
    for (const pr of pendingRows) {
      const k = `${pr.providerKey}|${pr.sku}|${pr.sizeNormalized}`;
      if (!pendingByTriple.has(k)) pendingByTriple.set(k, { id: pr.id });
    }

    type VariantBulkRow = {
      supplierVariantId: string;
      supplierSku: string;
      providerKey: string | null;
      gtin: string | null;
      price: number;
      stock: number;
      sizeRaw: string | null;
      sizeNormalized: string | null;
    };
    const variantBulkScratch: VariantBulkRow[] = [];
    const supplierUpdates: Array<{
      supplierVariantId: string;
      supplierSku?: string;
      providerKey?: string | null;
      gtin?: string | null;
      supplierBrand?: string | null;
      supplierProductName?: string | null;
      images?: unknown;
      hostedImageUrl?: string | null;
      supplierGender?: string | null;
      supplierColorway?: string | null;
    }> = [];
    const mappingUpserts: Array<{
      supplierVariantId: string;
      gtin: string | null;
      providerKey: string | null;
      status: string;
      kickdbVariantId?: string | null;
    }> = [];
    const canonicalIdByImportIndex: string[] = new Array(validImports.length);

    type RowWork = {
      v: ValidImportRow;
      providerKeyFromGtin: string | null;
      providedGtin: string | null;
    };
    const rowWork: RowWork[] = [];

    for (const v of validImports) {
      const existing = existingById.get(v.supplierVariantId);
      const existingGtin = existing?.gtin ?? null;
      const existingProviderKey = existing?.providerKey ?? null;
      const providedGtin = v.gtinProvided ?? null;
      const effectiveGtin = providedGtin ?? existingGtin;
      const providerKeyFromGtin = effectiveGtin
        ? buildProviderKey(effectiveGtin, v.supplierVariantId)
        : null;
      const providerKeyForDb = effectiveGtin
        ? (providerKeyFromGtin ?? existingProviderKey)
        : existingProviderKey;

      if (effectiveGtin) {
        assertMappingIntegrity({
          supplierVariantId: v.supplierVariantId,
          gtin: effectiveGtin,
          providerKey: providerKeyFromGtin,
          status: providedGtin ? "SUPPLIER_GTIN" : "MATCHED",
        });
      }

      variantBulkScratch.push({
        supplierVariantId: v.supplierVariantId,
        supplierSku: v.normalizedSku,
        providerKey: providerKeyForDb,
        gtin: effectiveGtin,
        price: v.price,
        stock: v.stock,
        sizeRaw: v.sizeRaw,
        sizeNormalized: v.normalizedSize,
      });
      rowWork.push({ v, providerKeyFromGtin, providedGtin });
    }

    const { rows: remappedVariantRows } = await remapRowsToExistingProviderKeyGtin(
      variantBulkScratch.map((row) => ({
        supplierVariantId: row.supplierVariantId,
        providerKey: row.providerKey,
        gtin: row.gtin,
      }))
    );

    const remappedScratch: VariantBulkRow[] = variantBulkScratch.map((row, i) => ({
      ...row,
      supplierVariantId: remappedVariantRows[i]!.supplierVariantId,
    }));

    for (let idx = 0; idx < rowWork.length; idx += 1) {
      const { v, providerKeyFromGtin, providedGtin } = rowWork[idx]!;
      const canonicalId = remappedVariantRows[idx]!.supplierVariantId;
      canonicalIdByImportIndex[idx] = canonicalId;
      seenSupplierVariantIds.add(v.supplierVariantId);
      seenSupplierVariantIds.add(canonicalId);

      if (providedGtin) {
        mappingUpserts.push({
          supplierVariantId: canonicalId,
          gtin: providedGtin,
          providerKey: providerKeyFromGtin ?? null,
          status: "SUPPLIER_GTIN",
          kickdbVariantId: null,
        });
      }
      if (
        v.productName ||
        v.brand ||
        v.imageUrl ||
        v.hostedImageUrl ||
        providedGtin ||
        v.supplierGender ||
        v.supplierColorway
      ) {
        supplierUpdates.push({
          supplierVariantId: canonicalId,
          supplierSku: v.normalizedSku,
          providerKey: providerKeyFromGtin ?? undefined,
          gtin: providedGtin ?? undefined,
          supplierBrand: v.brand ?? undefined,
          supplierProductName: v.productName ?? undefined,
          images: v.imageUrl ? [v.imageUrl] : undefined,
          hostedImageUrl: v.hostedImageUrl ?? undefined,
          supplierGender: v.supplierGender ?? undefined,
          supplierColorway: v.supplierColorway ?? undefined,
        });
      }
    }

    const variantBulkDedup = new Map<string, VariantBulkRow>();
    for (const row of remappedScratch) {
      variantBulkDedup.set(row.supplierVariantId, row);
    }
    const variantBulk = [...variantBulkDedup.values()];

    // Remap can point CSV rows at a canonical supplierVariantId that was NOT in the
    // original CSV id list (existingById was loaded only for those). Load those too
    // so the write-diff doesn't treat a live DB row as "missing".
    const remappedIdsMissingExisting = variantBulk
      .map((r) => r.supplierVariantId)
      .filter((id) => id && !existingById.has(id));
    for (const batch of chunkArray([...new Set(remappedIdsMissingExisting)], PARTNER_READ_CHUNK)) {
      if (batch.length === 0) continue;
      const found = await prismaAny.supplierVariant.findMany({
        where: { supplierVariantId: { in: batch } },
        select: {
          supplierVariantId: true,
          gtin: true,
          providerKey: true,
          price: true,
          stock: true,
          sizeRaw: true,
          sizeNormalized: true,
          supplierSku: true,
        },
      });
      for (const r of found) {
        existingById.set(r.supplierVariantId, {
          gtin: r.gtin ?? null,
          providerKey: r.providerKey ?? null,
          price: r.price ?? null,
          stock: r.stock ?? null,
          sizeRaw: r.sizeRaw ?? null,
          sizeNormalized: r.sizeNormalized ?? null,
          supplierSku: r.supplierSku ?? null,
        });
      }
    }

    // Diff vs DB: only rows whose import values differ need the heavy upsert. Existing rows
    // that are byte-identical just get lastSyncAt/updatedAt bumped (same effect the upsert's
    // ON CONFLICT path has on an unchanged row), turning most of NER's ~1M re-import rows
    // into cheap bulk touches. Conservative: anything not provably identical is fully upserted.
    const rowIsUnchanged = (
      existing: {
        gtin: string | null;
        providerKey: string | null;
        price: number | null;
        stock: number | null;
        sizeRaw: string | null;
        sizeNormalized: string | null;
        supplierSku: string | null;
      } | undefined,
      row: VariantBulkRow
    ): boolean => {
      if (!existing) return false;
      if (Number(existing.price) !== Number(row.price)) return false;
      if (Number(existing.stock) !== Number(row.stock)) return false;
      if ((existing.sizeRaw ?? null) !== (row.sizeRaw ?? null)) return false;
      if ((existing.sizeNormalized ?? null) !== (row.sizeNormalized ?? null)) return false;
      if ((existing.supplierSku ?? null) !== (row.supplierSku ?? null)) return false;
      // Upsert does gtin = COALESCE(existing, excluded): only changes when existing is null.
      if (existing.gtin == null && row.gtin != null) return false;
      // Upsert providerKey CASE: only changes when excluded.gtin set, existing key null, new key set.
      if (row.gtin != null && existing.providerKey == null && row.providerKey != null) return false;
      return true;
    };

    // VariantMapping FK → SupplierVariant.supplierVariantId. Never touch-only a row that still
    // needs a mapping upsert if we can't prove the SV exists (NER 1.6M import failed 23503).
    const mappingTargetIds = new Set(
      mappingUpserts.map((m) => m.supplierVariantId).filter(Boolean)
    );

    const changedRows: VariantBulkRow[] = [];
    const unchangedIds: string[] = [];
    for (const row of variantBulk) {
      const mustUpsertForMapping =
        mappingTargetIds.has(row.supplierVariantId) && !existingById.has(row.supplierVariantId);
      if (
        !mustUpsertForMapping &&
        rowIsUnchanged(existingById.get(row.supplierVariantId), row)
      ) {
        unchangedIds.push(row.supplierVariantId);
      } else {
        changedRows.push(row);
      }
    }

    for (const batch of chunkArray(changedRows, 400)) {
      await bulkUpsertSupplierVariantsPartnerImport(batch, now);
    }
    await bulkTouchSupplierVariantsLastSync(unchangedIds, now);
    console.info("[PARTNER-IMPORT] supplier-variant write diff", {
      total: variantBulk.length,
      changed: changedRows.length,
      unchangedTouched: unchangedIds.length,
      mappingTargets: mappingTargetIds.size,
    });
    // Stock/price are in the DB now; the Galaxus feed reads the snapshot, so ask for its rebuild
    // here rather than after the (long) mapping phase or the next night. 409 = already running.
    const rebuildOrigin = resolveAppOriginForPartnerJobs(ctx.origin ?? null);
    const rebuildDecision = decidePartnerImportSnapshotRebuild({
      changed: changedRows.length,
      dryRun: Boolean(ctx.dryRun),
      origin: rebuildOrigin,
    });
    if (rebuildDecision.rebuild && rebuildOrigin) {
      try {
        const res = await startFeedSnapshotRebuildAsync(rebuildOrigin);
        console.info("[PARTNER-IMPORT] feed snapshot rebuild requested", {
          changed: changedRows.length,
          accepted: res.ok,
          status: res.status ?? null,
          error: res.error ?? null,
        });
      } catch (error: any) {
        console.warn("[PARTNER-IMPORT] feed snapshot rebuild request failed", {
          message: error?.message ?? String(error),
        });
      }
    } else {
      console.info("[PARTNER-IMPORT] feed snapshot rebuild skipped", {
        reason: rebuildDecision.reason,
        changed: changedRows.length,
      });
    }
    const writeBatches = partnerImportWriteBatches();

    // Belt-and-suspenders: only map IDs that actually exist after the SV write (avoids
    // VariantMapping_supplierVariantId_fkey killing the whole NER import).
    let safeMappingUpserts = mappingUpserts;
    if (mappingUpserts.length > 0) {
      const mappingIds = [...mappingTargetIds];
      const present = new Set<string>();
      for (const batch of chunkArray(mappingIds, PARTNER_READ_CHUNK)) {
        const found = await prismaAny.supplierVariant.findMany({
          where: { supplierVariantId: { in: batch } },
          select: { supplierVariantId: true },
        });
        for (const r of found) present.add(r.supplierVariantId);
      }
      safeMappingUpserts = mappingUpserts.filter((m) => present.has(m.supplierVariantId));
      const dropped = mappingUpserts.length - safeMappingUpserts.length;
      if (dropped > 0) {
        console.warn("[PARTNER-IMPORT] skipped VariantMapping upserts missing SupplierVariant", {
          dropped,
          sample: mappingUpserts
            .filter((m) => !present.has(m.supplierVariantId))
            .slice(0, 5)
            .map((m) => m.supplierVariantId),
        });
      }
    }

    // bulkUpsertVariantMappings JOIN-filters missing SVs (23503 cannot fire), so batches are
    // sized for round trips: 100 rows meant ~25 000 statements for a NER file (≈ 2 h at the pooler).
    for (const batch of chunkArray(safeMappingUpserts, writeBatches.mapping)) {
      if (batch.length === 0) continue;
      await bulkUpsertVariantMappings(batch, now, { doNotDowngradeFromMatched: false });
    }
    for (const batch of chunkArray(supplierUpdates, writeBatches.supplierUpdate)) {
      if (batch.length === 0) continue;
      await bulkUpdateSupplierVariants(batch, now, { updateGtinWhenProvided: true });
    }

    /** After upserts, GTIN may only exist on the canonical (remapped) SupplierVariant row */
    const resolutionIds = new Set<string>();
    for (let vi = 0; vi < validImports.length; vi += 1) {
      const v = validImports[vi]!;
      resolutionIds.add(canonicalIdByImportIndex[vi] ?? v.supplierVariantId);
      resolutionIds.add(v.supplierVariantId);
    }
    const gtinBySupplierVariantId = new Map<string, string | null>();
    for (const batch of chunkArray([...resolutionIds], PARTNER_READ_CHUNK)) {
      if (batch.length === 0) continue;
      const found = await prismaAny.supplierVariant.findMany({
        where: { supplierVariantId: { in: batch } },
        select: { supplierVariantId: true, gtin: true },
      });
      for (const r of found) {
        gtinBySupplierVariantId.set(r.supplierVariantId, r.gtin ?? null);
      }
    }
    const pickValidGtin = (id: string): string | null => {
      const g = gtinBySupplierVariantId.get(id) ?? null;
      return g && validateGtin(g) ? g : null;
    };

    type UploadCreate = {
      uploadId: string | null;
      partnerId: string;
      supplierVariantId: string;
      providerKey: string;
      sku: string;
      sizeRaw: string;
      sizeNormalized: string;
      rawStock: number;
      price: number;
      status: string;
      gtinResolved: null;
    };
    const uploadCreates: UploadCreate[] = [];
    const uploadUpdates: Array<{ id: string; data: Record<string, unknown> }> = [];

    for (let vi = 0; vi < validImports.length; vi += 1) {
      const v = validImports[vi]!;
      const catalogId = canonicalIdByImportIndex[vi] ?? v.supplierVariantId;
      const resolvedGtin =
        v.gtinProvided ?? pickValidGtin(catalogId) ?? pickValidGtin(v.supplierVariantId);
      const isNewRow = !existingById.has(v.supplierVariantId);
      const shouldEnrich = isNewRow && !resolvedGtin;
      const tripleKey = `${v.providerKeyValue}|${v.normalizedSku}|${v.normalizedSize}`;
      const existingPending = pendingByTriple.get(tripleKey);

      if (shouldEnrich) {
        newRows += 1;
        if (existingPending) {
          uploadUpdates.push({
            id: existingPending.id,
            data: {
              uploadId: upload?.id ?? null,
              partnerId: ctx.partnerId,
              supplierVariantId: catalogId,
              providerKey: v.providerKeyValue,
              sku: v.normalizedSku,
              sizeRaw: v.sizeRaw,
              sizeNormalized: v.normalizedSize,
              rawStock: v.stock,
              price: v.price,
              status: "PENDING_ENRICH",
              gtinResolved: null,
              updatedAt: now,
            },
          });
        } else {
          uploadCreates.push({
            uploadId: upload?.id ?? null,
            partnerId: ctx.partnerId,
            supplierVariantId: catalogId,
            providerKey: v.providerKeyValue,
            sku: v.normalizedSku,
            sizeRaw: v.sizeRaw,
            sizeNormalized: v.normalizedSize,
            rawStock: v.stock,
            price: v.price,
            status: "PENDING_ENRICH",
            gtinResolved: null,
          });
        }
        rowOutcomes.push({ row: v.rowNum, status: "PENDING_ENRICH" });
      } else {
        if (existingPending) {
          uploadUpdates.push({
            id: existingPending.id,
            data: {
              supplierVariantId: catalogId,
              status: "RESOLVED",
              gtinResolved: resolvedGtin,
              updatedAt: now,
            },
          });
        }
        rowOutcomes.push({
          row: v.rowNum,
          status: "RESOLVED",
          gtin: resolvedGtin,
        });
      }
      importedRows += 1;
    }

    for (const batch of chunkArray(uploadCreates, 300)) {
      if (batch.length === 0) continue;
      await prismaAny.partnerUploadRow.createMany({ data: batch });
    }

    for (const batch of chunkArray(uploadUpdates, 40)) {
      if (batch.length === 0) continue;
      await prisma.$transaction(
        batch.map((u) =>
          prismaAny.partnerUploadRow.update({
            where: { id: u.id },
            data: u.data,
          })
        )
      );
    }
  }

  if (upload) {
    await prismaAny.partnerUpload.update({
      where: { id: upload.id },
      data: {
        status: errors.length ? "COMPLETED_WITH_ERRORS" : "COMPLETED",
        totalRows: Math.max(rows.length - 1, 0),
        importedRows,
        errorRows: errors.length,
        errorsJson: errors.length ? errors : null,
      },
    });
  }

  let removedMissing = 0;
  let delistedZeroed = 0;
  let removeSkipped = false;
  if (!dryRun && !errors.length && cleanPartnerKey && seenSupplierVariantIds.size > 0) {
    const existing = await prismaAny.supplierVariant.findMany({
      where: { supplierVariantId: { startsWith: `${cleanPartnerKey}:` } },
      select: { supplierVariantId: true },
    });
    const missing = existing
      .map((row: { supplierVariantId: string }) => row.supplierVariantId)
      .filter((id: string) => !seenSupplierVariantIds.has(id));
    const maxRatio = Math.max(
      0.05,
      Math.min(0.95, Number(process.env.GALAXUS_PARTNER_CSV_MAX_DELETE_RATIO ?? 0.35))
    );
    const deleteRatio =
      existing.length > 0 ? missing.length / existing.length : 0;
    if (existing.length >= 100 && deleteRatio > maxRatio) {
      removeSkipped = true;
      console.error("[PARTNER][CSV] refuse delist-after-absence — coverage collapse", {
        partnerKey: cleanPartnerKey,
        existing: existing.length,
        seenInCsv: seenSupplierVariantIds.size,
        missing: missing.length,
        deleteRatio: Number(deleteRatio.toFixed(3)),
        maxRatio,
      });
    } else {
      // Capture the delisted keys' providerKeys BEFORE deleting the rows. A hard delete alone
      // removes the row from the export, so no QuantityOnStock=0 is ever emitted and Galaxus
      // keeps selling the cached offer (the NER phantom-sale bug). So we assert 0 in the feed
      // snapshot first; the end-of-import push then tells Galaxus to delist.
      const missingProviderKeys = new Set<string>();
      for (const batch of chunkArray(missing, PARTNER_READ_CHUNK)) {
        const found = await prismaAny.supplierVariant.findMany({
          where: { supplierVariantId: { in: batch } },
          select: { providerKey: true },
        });
        for (const r of found) {
          const pk = String(r.providerKey ?? "").trim();
          if (pk) missingProviderKeys.add(pk);
        }
      }
      for (const batch of chunkArray(missing, 500)) {
        const res = await prismaAny.supplierVariant.deleteMany({
          where: { supplierVariantId: { in: batch } },
        });
        removedMissing += res.count ?? 0;
      }
      for (const batch of chunkArray([...missingProviderKeys], 2000)) {
        await prismaAny.$executeRaw(Prisma.sql`
          UPDATE "GalaxusFeedStockSnapshot"
          SET "rowJson" = jsonb_set("rowJson"::jsonb, '{QuantityOnStock}', '"0"'), "updatedAt" = now()
          WHERE "providerKey" IN (${Prisma.join(batch)})
            AND ("rowJson"->>'QuantityOnStock') IS DISTINCT FROM '0'`);
        await prismaAny.galaxusFeedOfferSnapshot.deleteMany({
          where: { providerKey: { in: batch } },
        });
      }
      delistedZeroed = missingProviderKeys.size;
    }
  } else {
    removeSkipped = true;
  }
  if (delistedZeroed > 0 || removedMissing > 0) {
    console.info("[PARTNER-IMPORT] delist-after-absence", {
      partnerKey: cleanPartnerKey,
      removedMissing,
      delistedZeroed,
    });
  }

  if (!dryRun && importedRows > 0 && ctx.origin) {
    await requestFeedPush({
      origin: ctx.origin,
      scope: "full",
      triggerSource: "partner-admin",
      runNow: true,
    });
  }

  // Do not enqueue kickdb-enrich-missing here: it scans the whole partner prefix.

  rowOutcomes.sort((a, b) => a.row - b.row);

  // Queue one-shot enrich jobs from DB total (includes backlog from earlier uploads), not only
  // rows marked PENDING_ENRICH in this file — otherwise old pending lines never get a job until
  // someone clicks Force re-enrich.
  if (!dryRun && importedRows > 0 && partnerKey) {
    const pendingEnrichTotal = await prismaAny.partnerUploadRow.count({
      where: { providerKey: partnerKey, status: "PENDING_ENRICH" },
    });
    if (pendingEnrichTotal > 0) {
      const batchLimit = 2000;
      const jobCount = Math.ceil(pendingEnrichTotal / batchLimit);
      const jobOrigin = resolveAppOriginForPartnerJobs(ctx.origin ?? null);
      for (let j = 0; j < jobCount; j++) {
        const job = await enqueueJob(
          "partner-upload-enrich",
          { partnerKey, limit: batchLimit, force: false, origin: jobOrigin },
          { priority: 0, groupKey: partnerKey }
        );
        if (j === 0) enrichJobId = job.id;
      }
    }
  }

  return {
    uploadId: upload?.id ?? null,
    enrichJobId,
    importedRows,
    newRows,
    errorRows: errors.length,
    errors,
    rows: rowOutcomes,
    dryRun,
    removedMissing,
    removeSkipped,
  };
}
