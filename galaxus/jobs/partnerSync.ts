import { prisma } from "@/app/lib/prisma";
import { assertMappingIntegrity, buildProviderKey, normalizeProviderKey } from "@/galaxus/supplier/providerKey";
import { normalizeSize, normalizeSku, validateGtin } from "@/app/lib/normalize";
import { Prisma } from "@prisma/client";
import {
  bulkInsertSupplierVariantsByProviderKeyGtin,
  bulkUpdateSupplierVariantsByProviderKeyGtin,
  bulkUpsertVariantMappings,
  chunkArray,
  remapRowsToExistingProviderKeyGtin,
} from "@/galaxus/jobs/bulkSql";
import {
  gatePartnerSyncForTheSupplier,
  isThePartnerUploadProviderKey,
  isTheSupplierEnabled,
} from "@/galaxus/supplier/theSupplierPolicy";

type PartnerSyncOptions = {
  limit?: number;
  offset?: number;
  partnerKey?: string;
};

type PartnerSyncResult = {
  scanned: number;
  processed: number;
  created: number;
  updated: number;
  skippedInvalid: number;
  removedZeroStock: number;
  mappingInserted: number;
  mappingUpdated: number;
  durationMs: number;
};

function buildSupplierVariantId(providerKey: string, sku: string, sizeNormalized: string) {
  const cleanKey = providerKey.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const cleanSku = sku.trim().toUpperCase().replace(/[^A-Z0-9.-]/g, "");
  const cleanSize = sizeNormalized.trim().toUpperCase().replace(/[^A-Z0-9.-]/g, "");
  return `${cleanKey}:${cleanSku}-${cleanSize}`;
}

const emptyPartnerSyncResult = (startedAt: number): PartnerSyncResult => ({
  scanned: 0,
  processed: 0,
  created: 0,
  updated: 0,
  skippedInvalid: 0,
  removedZeroStock: 0,
  mappingInserted: 0,
  mappingUpdated: 0,
  durationMs: Date.now() - startedAt,
});

/**
 * Newest upload per partner. Older uploads are history: replaying their RESOLVED rows re-creates
 * SupplierVariants the latest import already removed (NER: ~88k stale rows per cycle, stock up
 * to 5815, no catalog identity). Inbox rows (`uploadId` null) stay eligible.
 */
export async function loadLatestPartnerUploadIds(partnerKeyFilter?: string | null): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT DISTINCT ON (u."partnerId") u."id"
    FROM "public"."PartnerUpload" u
    JOIN "public"."Partner" p ON p."id" = u."partnerId"
    ${partnerKeyFilter ? Prisma.sql`WHERE lower(p."key") = ${partnerKeyFilter.toLowerCase()}` : Prisma.empty}
    ORDER BY u."partnerId", u."createdAt" DESC
  `);
  return rows.map((row) => row.id);
}

export async function runPartnerSync(options: PartnerSyncOptions = {}): Promise<PartnerSyncResult> {
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 2000);
  const offset = Math.max(options.offset ?? 0, 0);
  const partnerKeyFilter = normalizeProviderKey(options.partnerKey);
  const startedAt = Date.now();

  const partnerGate = gatePartnerSyncForTheSupplier(partnerKeyFilter);
  if (!partnerGate.allowed) {
    console.info("[galaxus][sync:partner] skipped", { reason: partnerGate.reason, partnerKeyFilter });
    return emptyPartnerSyncResult(startedAt);
  }

  const latestUploadIds = await loadLatestPartnerUploadIds(partnerKeyFilter);
  const rows = await (prisma as any).partnerUploadRow.findMany({
    where: {
      status: "RESOLVED",
      gtinResolved: { not: null },
      OR: [{ uploadId: null }, { uploadId: { in: latestUploadIds } }],
      ...(partnerKeyFilter ? { providerKey: partnerKeyFilter } : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
    skip: offset,
  });
  const scanned = rows.length;

  let processed = 0;
  let created = 0;
  let updated = 0;
  let skippedInvalid = 0;
  let removedZeroStock = 0;
  let mappingInserted = 0;
  let mappingUpdated = 0;

  const now = new Date();
  const offers: Array<{
    providerKey: string;
    gtin: string;
    supplierVariantId: string;
    supplierSku: string;
    sizeRaw: string;
    sizeNormalized: string;
    stock: number;
    price: number;
  }> = [];
  const zeroStockPairs: Array<{ providerKey: string; gtin: string }> = [];

  const seenSupplierVariantIds = new Set<string>();
  for (const row of rows) {
    const supplierCode = normalizeProviderKey(row.providerKey);
    if (!isTheSupplierEnabled() && isThePartnerUploadProviderKey(row.providerKey)) {
      skippedInvalid += 1;
      continue;
    }
    const gtin = validateGtin(row.gtinResolved) ? row.gtinResolved : null;
    if (!supplierCode || !gtin) {
      skippedInvalid += 1;
      continue;
    }
    const sku = normalizeSku(row.sku) ?? row.sku;
    const sizeNormalized = normalizeSize(row.sizeNormalized ?? row.sizeRaw) ?? row.sizeRaw;
    if (!sku || !sizeNormalized) {
      skippedInvalid += 1;
      continue;
    }
    const supplierVariantId = buildSupplierVariantId(supplierCode, sku, sizeNormalized);
    if (seenSupplierVariantIds.has(supplierVariantId)) {
      // Same logical variant can appear multiple times in partner upload history.
      // Keep newest row only (rows sorted by updatedAt desc).
      continue;
    }
    seenSupplierVariantIds.add(supplierVariantId);
    const providerKey = buildProviderKey(gtin, supplierVariantId);
    if (!providerKey) {
      skippedInvalid += 1;
      continue;
    }
    assertMappingIntegrity({
      supplierVariantId,
      gtin,
      providerKey,
      status: "MATCHED",
    });
    const stock = Number(row.rawStock ?? 0);
    const price = Number(row.price ?? 0);
    if (stock <= 0) {
      zeroStockPairs.push({ providerKey, gtin });
      continue;
    }

    offers.push({
      providerKey,
      gtin,
      supplierVariantId,
      supplierSku: sku,
      sizeRaw: row.sizeRaw,
      sizeNormalized,
      stock,
      price,
    });
  }

  processed = offers.length;
  const remapped = await remapRowsToExistingProviderKeyGtin(
    offers.map((offer) => ({
      supplierVariantId: offer.supplierVariantId,
      providerKey: offer.providerKey,
      gtin: offer.gtin,
    }))
  );
  const supplierVariantIdByPair = new Map(
    remapped.rows.map((row) => [`${row.providerKey}__${row.gtin}`, row.supplierVariantId])
  );
  const normalizedOffers = offers.map((offer) => {
    const key = `${offer.providerKey}__${offer.gtin}`;
    const remappedSupplierVariantId = supplierVariantIdByPair.get(key);
    return remappedSupplierVariantId
      ? { ...offer, supplierVariantId: remappedSupplierVariantId }
      : offer;
  });

  // Zero-out sold-out partner offers instead of deleting: keeps the SV + mapping
  // alive so physical warehouse stock (Bussigny / Antica / Lab / COLD BIEN) can
  // still merge onto the Galaxus feed via `mergePhysicalWithDropship` when the
  // partner has no dropship qty. Skip anything that is manualLock (soldes) or
  // still has physical mirror stock > 0.
  for (const batch of chunkArray(zeroStockPairs, 500)) {
    const pairs = batch.map((o) => Prisma.sql`(${o.providerKey}, ${o.gtin})`);
    const rows = await prisma.$queryRaw<
      Array<{ supplierVariantId: string; gtin: string; hasPhysical: boolean }>
    >(
      Prisma.sql`
        SELECT
          sv."supplierVariantId",
          sv."gtin",
          EXISTS (
            SELECT 1
            FROM "public"."ShopifyVariantLocationStock" s
            WHERE s."sourceType" = 'physical'
              AND s."available"  > 0
              AND regexp_replace(COALESCE(s."gtin", ''), '^0+', '') = regexp_replace(sv."gtin", '^0+', '')
          ) AS "hasPhysical"
        FROM "public"."SupplierVariant" sv
        WHERE (sv."providerKey", sv."gtin") IN (${Prisma.join(pairs)})
          AND sv."manualLock" IS NOT TRUE
      `
    );
    const idsToZero = rows
      .filter((r) => r.hasPhysical)
      .map((r) => r.supplierVariantId);
    const idsToDelete = rows
      .filter((r) => !r.hasPhysical)
      .map((r) => r.supplierVariantId);

    if (idsToZero.length > 0) {
      const zero = await prisma.supplierVariant.updateMany({
        where: { supplierVariantId: { in: idsToZero } },
        data: { stock: 0, updatedAt: now },
      });
      // Count zeroed rows toward "removed" so metrics keep working.
      removedZeroStock += zero.count;
    }
    if (idsToDelete.length > 0) {
      const res = await prisma.supplierVariant.deleteMany({
        where: { supplierVariantId: { in: idsToDelete } },
      });
      removedZeroStock += res.count;
    }
  }

  for (const batch of chunkArray(normalizedOffers, 500)) {
    created += await bulkInsertSupplierVariantsByProviderKeyGtin(
      batch.map((o) => ({
        supplierVariantId: o.supplierVariantId,
        supplierSku: o.supplierSku,
        providerKey: o.providerKey,
        gtin: o.gtin,
        price: o.price,
        stock: o.stock,
        sizeRaw: o.sizeRaw,
        sizeNormalized: o.sizeNormalized,
      })),
      now
    );

    updated += await bulkUpdateSupplierVariantsByProviderKeyGtin(
      batch.map((o) => ({
        providerKey: o.providerKey,
        gtin: o.gtin,
        supplierSku: o.supplierSku,
        price: o.price,
        stock: o.stock,
        sizeRaw: o.sizeRaw,
        sizeNormalized: o.sizeNormalized,
      })),
      now
    );
  }

  // Build mappings by resolving the actual supplierVariantId for each (providerKey, gtin).
  for (const batch of chunkArray(normalizedOffers, 500)) {
    const pairs = batch.map((o) => Prisma.sql`(${o.providerKey}, ${o.gtin})`);
    const found = await prisma.$queryRaw<Array<{ supplierVariantId: string; providerKey: string; gtin: string }>>(
      Prisma.sql`
          SELECT "supplierVariantId", "providerKey", "gtin"
          FROM "public"."SupplierVariant"
          WHERE ("providerKey","gtin") IN (${Prisma.join(pairs)})
        `
    );
    const mappingRows = (found ?? []).map((r) => {
      const providerKey = buildProviderKey(r.gtin, r.supplierVariantId);
      const payload = {
        supplierVariantId: r.supplierVariantId,
        gtin: r.gtin,
        providerKey,
        status: "MATCHED",
      };
      assertMappingIntegrity(payload);
      return payload;
    });
    const res = await bulkUpsertVariantMappings(mappingRows, now, {
      doNotDowngradeFromMatched: true,
      onlySetPendingIfMissing: true,
    });
    mappingInserted += res.inserted;
    mappingUpdated += res.updated;
  }

  const durationMs = Date.now() - startedAt;
  console.info("[galaxus][sync:partner] done", {
    scanned,
    processed,
    insertedCount: created,
    updatedCount: updated,
    skippedInvalid,
    removedZeroStock,
    mappingInserted,
    mappingUpdated,
    durationMs,
  });

  return {
    scanned,
    processed,
    created,
    updated,
    skippedInvalid,
    removedZeroStock,
    mappingInserted,
    mappingUpdated,
    durationMs,
  };
}
