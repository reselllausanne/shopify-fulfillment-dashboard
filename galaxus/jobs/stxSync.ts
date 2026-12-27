import { prisma, prismaDirect } from "@/app/lib/prisma";
import { validateGtin } from "@/app/lib/normalize";
import { withOfficialGtins } from "@/galaxus/gtin/officialGtins";
import { fetchStockxProductByIdOrSlugRaw, extractVariantGtin, extractVariantEan } from "@/galaxus/kickdb/client";
import { assertMappingIntegrity, buildProviderKey } from "@/galaxus/supplier/providerKey";
import { stxDataSource } from "@/pckt/config";
import { listForceImportStxSupplierVariantIds } from "@/galaxus/stx/forceImportSlugs";
import { type StxDeliveryType } from "@/galaxus/stx/offerSelection";
import {
  allowsStxStandardImport,
  buildStxDualPriceFields,
  stxProductAskMedian,
} from "@/galaxus/stx/variantPriceLanes";
import {
  bumpKickdbRawFetchedAtForPythonRetry,
  runPlannedShopifyStxPriceSyncForSupplierVariantIds,
} from "@/shopify/stx/shopifyStxPriceSyncPlan";
import { syncShopifyStxPricesForGtins } from "@/shopify/stx/syncShopifyStxPrices";
import { syncShopifyStxStockForKickdbProduct } from "@/shopify/stx/stxStockShopify";
import {
  bulkInsertSupplierVariants,
  bulkUpdateSupplierVariants,
  bulkUpsertVariantMappings,
  chunkArray,
  createLimiter,
  remapRowsToExistingProviderKeyGtin,
} from "@/galaxus/jobs/bulkSql";
import { resolveCanonicalKickdbImageList } from "@/galaxus/kickdb/imageResolver";
import { scheduleStxRefreshMarketplaceFeedPush } from "@/galaxus/ops/stxRefreshFeedPush";
import { rememberExpressShelfStandardAsksFromPayload } from "@/galaxus/stx/expressShelfLockDb";
import { IngestLogBatch } from "@/galaxus/jobs/ingestLogBatch";
import {
  loadFocusBrandOverdueProducts,
  mergeStxRefreshTargets,
} from "@/galaxus/jobs/stxRefreshPriority";

export type StxSyncResult = {
  /** Products whose StockX fetch failed: their prices were not refreshed. */
  failedProductIds?: string[];
  processedProducts: number;
  processedVariants: number;
  created: number;
  updated: number;
  mappingInserted: number;
  mappingUpdated: number;
  removedMissingOrIneligible: number;
  /** STX variants set to stock 0 because they no longer appear in the eligible refresh batch (price refresh only). */
  stockZeroed?: number;
  /** Shopify Website-stock sizes zeroed because StockX shows 0 asks live. */
  shopifySoldoutZeroed?: number;
  /** Shopify Website-stock sizes set back to 1 because StockX has asks again. */
  shopifyStockRestored?: number;
  /** Products touched this shard (including KickDB fetch failures we rotated past). */
  productsSeen?: number;
  durationMs: number;
};

type StxSyncOptions = {
  limitProducts?: number;
  concurrency?: number;
};

/** Default shard size so one ops-background run finishes in ~1h (not 17h). Env override. */
function readStxRefreshProductBatch(): number {
  const n = Number.parseInt(String(process.env.STX_REFRESH_PRODUCT_BATCH ?? "8000"), 10);
  return Number.isFinite(n) && n > 0 ? n : 8000;
}

function readStxRefreshConcurrency(): number {
  const n = Number.parseInt(String(process.env.STX_REFRESH_CONCURRENCY ?? "4"), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 8) : 4;
}

/** Session-mode client when available — long bulk writes die on :6543 transaction pooler. */
function stxDb() {
  return prismaDirect ?? prisma;
}

async function bumpKickdbLastFetchedAt(kickdbProductIds: string[], at: Date): Promise<void> {
  const ids = kickdbProductIds.map((id) => String(id ?? "").trim()).filter(Boolean);
  if (ids.length === 0) return;
  const db = stxDb() as any;
  for (const batch of chunkArray(ids, 500)) {
    await db.kickDBProduct.updateMany({
      where: { kickdbProductId: { in: batch } },
      data: { lastFetchedAt: at },
    });
  }
}

type SelectedOffer = {
  deliveryType: StxDeliveryType;
  price: number;
  asks: number;
};

type ParsedStxRow = {
  supplierVariantId: string;
  supplierSku: string;
  providerKey: string | null;
  gtin: string | null;
  price: number;
  stock: number;
  sizeRaw: string | null;
  sizeNormalized?: string | null;
  supplierBrand: string | null;
  supplierProductName: string | null;
  images: unknown;
  leadTimeDays: number | null;
  deliveryType: StxDeliveryType;
  suggestedRetailPriceInclVat: number | null;
  standardBuyPrice: number | null;
  expressBuyPrice: number | null;
  standardSuggestedRetailPriceInclVat: number | null;
  /** Both StockX lanes were resolved for this row, so a null lane means "gone". */
  lanesEvaluated: boolean;
};

const STX_PREFIX = "stx_";
/** Per-product ingest log line (11 lines × ~17k products a day). Off by default since 2026-12-07. */
const INGEST_LOG_EACH = String(process.env.GALAXUS_INGEST_LOG_EACH ?? "").trim() === "1";
const ingestLogBatch = new IngestLogBatch({ maxProducts: 200, maxAgeMs: 60_000 });

function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * KickDB `GET /stockx/products/:id` accepts UUID or slug. Prefer `urlKey` (slug) when present — in practice
 * the slug path can return fresher CHF asks than the UUID for the same product.
 */
export function kickdbStockxFetchId(row: { kickdbProductId: string; urlKey?: string | null }): string {
  const slug = String(row?.urlKey ?? "").trim();
  if (slug.length > 0) return slug;
  return String(row?.kickdbProductId ?? "").trim();
}

function pickSizeRawEuFirst(variant: any): string | null {
  const directEu = pickString(variant?.size_eu);
  if (directEu) return directEu;
  const sizes = Array.isArray(variant?.sizes) ? variant.sizes : [];
  for (const entry of sizes) {
    const type = String(entry?.type ?? "").toLowerCase();
    if (type === "eu") {
      const size = pickString(entry?.size);
      if (size) return size;
    }
  }
  return pickString(variant?.size);
}

/** Canonical HD list only — never persist StockX API thumbnails into SupplierVariant.images. */
function pickImages(product: any): string[] | null {
  const images = resolveCanonicalKickdbImageList(product, {
    logContext: {
      kickdbProductId: pickString(product?.id),
      styleId: pickString(product?.sku, product?.style_id, product?.styleId),
    },
  });
  return images.length > 0 ? images : null;
}

function stxVariantSyncPatch(row: ParsedStxRow) {
  return {
    supplierVariantId: row.supplierVariantId,
    price: row.price,
    stock: row.stock,
    deliveryType: row.deliveryType,
    suggestedRetailPriceInclVat: row.suggestedRetailPriceInclVat,
    standardBuyPrice: row.standardBuyPrice,
    expressBuyPrice: row.expressBuyPrice,
    standardSuggestedRetailPriceInclVat: row.standardSuggestedRetailPriceInclVat,
    // Nightly/targeted refresh always recomputed both lanes; null express must clear DB.
    lanesEvaluated: true,
  };
}

function extractRowsFromPayload(payload: any, productId: string) {
  const rows: ParsedStxRow[] = [];
  const variants = Array.isArray(payload?.variants) ? payload.variants : [];
  const productAskMedian = stxProductAskMedian(variants);
  const supplierBrand = pickString(payload?.brand);
  const supplierProductName = pickString(payload?.title, payload?.primary_title, payload?.secondary_title);
  const images = pickImages(payload);
  const supplierSkuFallback =
    pickString(payload?.sku, payload?.model, payload?.slug, payload?.id) ?? `${STX_PREFIX}${productId}`;
  const forceImport = allowsStxStandardImport(payload);

  for (const variant of variants) {
    const variantId = pickString(variant?.id);
    if (!variantId) continue;

    const gtinRaw = pickString(extractVariantGtin(variant));
    const gtin = gtinRaw && validateGtin(gtinRaw) ? gtinRaw : null;
    if (!gtin) continue;

    const lanes = buildStxDualPriceFields(variant, payload, supplierProductName, {
      forceImport,
      slug: pickString(payload?.slug, payload?.url_key, payload?.urlKey),
      productAskMedian,
    });
    if (!lanes) continue;

    const supplierVariantId = `${STX_PREFIX}${variantId}`;
    const providerKey = buildProviderKey(gtin, supplierVariantId);
    if (!providerKey) continue;

    rows.push({
      supplierVariantId,
      supplierSku: supplierSkuFallback,
      providerKey,
      gtin,
      price: lanes.price,
      stock: lanes.stock,
      sizeRaw: pickSizeRawEuFirst(variant),
      supplierBrand,
      supplierProductName,
      images,
      leadTimeDays: null,
      deliveryType: lanes.deliveryType,
      suggestedRetailPriceInclVat: lanes.suggestedRetailPriceInclVat,
      standardBuyPrice: lanes.standardBuyPrice,
      expressBuyPrice: lanes.expressBuyPrice,
      standardSuggestedRetailPriceInclVat: lanes.standardSuggestedRetailPriceInclVat,
      lanesEvaluated: true,
    });
  }
  return rows;
}

/**
 * Rows a price/stock refresh keeps alive: GTIN rows plus offered no-GTIN (PENDING_GTIN) rows.
 * No-GTIN sizes are still sold on Shopify; leaving them out of the eligible set made the zero
 * pass treat every offered no-GTIN size as a lost offer.
 */
async function parseStxRefreshRows(
  payload: any,
  productId: string
): Promise<{ rows: ParsedStxRow[]; remapped: number }> {
  const offeredNoGtin = extractOfferedRowsKeepNoGtin(payload, productId).filter((r) => !r.gtin);
  return remapRowsToExistingProviderKeyGtin<ParsedStxRow>([
    ...extractRowsFromPayload(payload, productId),
    ...offeredNoGtin,
  ]);
}

/**
 * Shopify Website stock follows the live payload whenever a size sold out (zero pass) or is
 * offered again while the DB still has it at 0. Must run before the bulk DB update.
 */
async function syncShopifyStockAfterRefresh(
  kickdbProductId: string,
  payload: unknown,
  rows: ParsedStxRow[],
  stockZeroed: number
): Promise<{ zeroed: number; restored: number }> {
  if (!kickdbProductId) return { zeroed: 0, restored: 0 };
  if (stockZeroed === 0) {
    const offeredIds = rows.filter((r) => r.stock > 0).map((r) => r.supplierVariantId);
    const backInStock =
      offeredIds.length === 0
        ? 0
        : await prisma.supplierVariant.count({
            where: { supplierVariantId: { in: offeredIds }, stock: { lte: 0 } },
          });
    if (backInStock === 0) return { zeroed: 0, restored: 0 };
  }
  return syncShopifyStxStockForKickdbProduct(kickdbProductId, payload);
}

/**
 * Supplier STX rows linked to this KickDB product (via VariantMapping → KickDBVariant).
 */
async function listStxSupplierVariantIdsForKickdbProductId(kickdbProductId: string): Promise<string[]> {
  const id = String(kickdbProductId ?? "").trim();
  if (!id) return [];
  const rows = await prisma.$queryRaw<Array<{ supplierVariantId: string }>>`
    SELECT sv."supplierVariantId"
    FROM "public"."SupplierVariant" sv
    INNER JOIN "public"."VariantMapping" vm ON vm."supplierVariantId" = sv."supplierVariantId"
    INNER JOIN "public"."KickDBVariant" kv ON kv.id = vm."kickdbVariantId"
    INNER JOIN "public"."KickDBProduct" kp ON kp.id = kv."productId"
    WHERE kp."kickdbProductId" = ${id}
      AND sv."supplierVariantId" LIKE ${STX_PREFIX + "%"}
  `;
  return rows.map((r) => r.supplierVariantId).filter(Boolean);
}

/**
 * Price refresh only: variants that stay in DB but are no longer returned as eligible (0 asks on every
 * lane, bad GTIN, size removed from StockX payload, etc.) get stock 0 instead of keeping a stale ask
 * count / price-looking state. Applies to LEGO the same as sneakers (express preferred, else standard).
 * Does not touch manualLock rows (bulkUpdateSupplierVariants skips them).
 */
async function zeroStockForStxVariantsNotInEligibleBatch(
  kickdbProductId: string,
  eligibleSupplierVariantIds: Set<string>,
  now: Date,
  options?: { skip?: boolean }
): Promise<number> {
  if (options?.skip) return 0;
  const dbIds = await listStxSupplierVariantIdsForKickdbProductId(kickdbProductId);
  const toZero = dbIds.filter((sid) => !eligibleSupplierVariantIds.has(sid));
  if (toZero.length === 0) return 0;
  let n = 0;
  for (const batch of chunkArray(toZero, 500)) {
    n += await bulkUpdateSupplierVariants(
      batch.map((supplierVariantId) => ({ supplierVariantId, stock: 0 })),
      now,
      { updateGtinWhenProvided: false }
    );
  }
  return n;
}

/**
 * Zero stock for `stx_{variantId}` rows present in the SSE payload but no longer eligible
 * (0 asks on every lane, invalid GTIN, etc.). Works even when VariantMapping is missing.
 */
async function zeroStockForPayloadStxVariantsNotInEligibleBatch(
  payload: any,
  eligibleSupplierVariantIds: Set<string>,
  now: Date,
  options?: { skip?: boolean }
): Promise<number> {
  if (options?.skip) return 0;
  const variants = Array.isArray(payload?.variants) ? payload.variants : [];
  const toZero: string[] = [];
  for (const variant of variants) {
    const variantId = pickString(variant?.id);
    if (!variantId) continue;
    const supplierVariantId = `${STX_PREFIX}${variantId}`;
    if (!eligibleSupplierVariantIds.has(supplierVariantId)) {
      toZero.push(supplierVariantId);
    }
  }
  if (toZero.length === 0) return 0;
  let n = 0;
  for (const batch of chunkArray(toZero, 500)) {
    n += await bulkUpdateSupplierVariants(
      batch.map((supplierVariantId) => ({ supplierVariantId, stock: 0 })),
      now,
      { updateGtinWhenProvided: false }
    );
  }
  return n;
}

/** Parsed row for full ingest — includes identifiers needed to (re)create KickDBVariant links. */
type IngestParsedRow = ParsedStxRow & {
  kickdbVariantExternalId: string;
  sizeUs: string | null;
  sizeEu: string | null;
  ean: string | null;
};

/**
 * Parse every variant that currently has a USABLE StockX ask (express or standard).
 * Unlike `extractRowsFromPayload`, no-GTIN rows are KEPT (stored as PENDING_GTIN). Standard-only
 * rows are stored for Shopify sync; Galaxus/Decathlon export skips them unless LEGO / force-import.
 * Variants with no usable offer are omitted; lost offers are zero-stocked in `ingestStxFromRawPayload`.
 */
function extractOfferedRowsKeepNoGtin(payload: any, productId: string): IngestParsedRow[] {
  const rows: IngestParsedRow[] = [];
  const variants = Array.isArray(payload?.variants) ? payload.variants : [];
  const productAskMedian = stxProductAskMedian(variants);
  const supplierBrand = pickString(payload?.brand);
  const supplierProductName = pickString(payload?.title, payload?.primary_title, payload?.secondary_title);
  const images = pickImages(payload);
  const supplierSkuFallback =
    pickString(payload?.sku, payload?.model, payload?.slug, payload?.id) ?? `${STX_PREFIX}${productId}`;
  const forceImport = allowsStxStandardImport(payload);

  for (const variant of variants) {
    const variantId = pickString(variant?.id);
    if (!variantId) continue;

    const lanes = buildStxDualPriceFields(variant, payload, supplierProductName, {
      forceImport,
      slug: pickString(payload?.slug, payload?.url_key, payload?.urlKey),
      productAskMedian,
    });
    if (!lanes) continue;

    const gtinRaw = pickString(extractVariantGtin(variant));
    const gtin = gtinRaw && validateGtin(gtinRaw) ? gtinRaw : null;
    const supplierVariantId = `${STX_PREFIX}${variantId}`;
    const providerKey = gtin ? buildProviderKey(gtin, supplierVariantId) : null;

    rows.push({
      supplierVariantId,
      supplierSku: supplierSkuFallback,
      providerKey,
      gtin,
      price: lanes.price,
      stock: lanes.stock,
      sizeRaw: pickSizeRawEuFirst(variant),
      supplierBrand,
      supplierProductName,
      images,
      leadTimeDays: null,
      deliveryType: lanes.deliveryType,
      suggestedRetailPriceInclVat: lanes.suggestedRetailPriceInclVat,
      standardBuyPrice: lanes.standardBuyPrice,
      expressBuyPrice: lanes.expressBuyPrice,
      standardSuggestedRetailPriceInclVat: lanes.standardSuggestedRetailPriceInclVat,
      lanesEvaluated: true,
      kickdbVariantExternalId: variantId,
      sizeUs: pickString(variant?.size_us),
      sizeEu: pickString(variant?.size_eu),
      ean: pickString(extractVariantEan(variant)),
    });
  }
  return rows;
}

/** `stx_{variantId}` ids buyable (stock > 0) in a KicksDB product payload. */
export function listOfferedStxSupplierVariantIds(payload: any, productId: string): Set<string> {
  return new Set(
    extractOfferedRowsKeepNoGtin(payload, productId)
      .filter((row) => Number(row.stock) > 0)
      .map((row) => row.supplierVariantId)
  );
}

/**
 * True when the set of buyable STX sizes differs between two payloads of the same product.
 * Missing `before` counts as changed so the Shopify consumer re-checks the product.
 */
export function stxOfferedSizesChanged(before: unknown, after: unknown, productId: string): boolean {
  if (!before || typeof before !== "object") return true;
  const a = listOfferedStxSupplierVariantIds(before, productId);
  const b = listOfferedStxSupplierVariantIds(after, productId);
  if (a.size !== b.size) return true;
  for (const id of a) if (!b.has(id)) return true;
  return false;
}

/**
 * Product delisted on KicksDB (fetch 404). Zero stock on every STX `SupplierVariant` linked to it
 * (price preserved; `manualLock` rows skipped) so the Galaxus feed drops it to out-of-stock.
 */
export async function zeroStxStockForKickdbProduct(kickdbProductId: string): Promise<number> {
  const now = new Date();
  const ids = await listStxSupplierVariantIdsForKickdbProductId(kickdbProductId);
  if (ids.length === 0) return 0;
  let n = 0;
  for (const batch of chunkArray(ids, 500)) {
    n += await bulkUpdateSupplierVariants(
      batch.map((supplierVariantId) => ({ supplierVariantId, stock: 0 })),
      now,
      { updateGtinWhenProvided: false }
    );
  }
  return n;
}

export type StxIngestResult = {
  offeredVariants: number;
  created: number;
  updated: number;
  stockZeroed: number;
  mappingsInserted: number;
  mappingsUpdated: number;
  durationMs: number;
};

/**
 * Marketplace DB bridge (create + maintain) from a raw KicksDB product payload — no extra API call.
 *
 * On every SSE event, `/api/kickdb/upsert` calls this so the Galaxus DB is driven end-to-end by the
 * SSE stream (the manual slug-import page is no longer required):
 *   - CREATE a `SupplierVariant` + `VariantMapping` for every offered variant (GTIN → SUPPLIER_GTIN;
 *     no GTIN → PENDING_GTIN, tracked but auto-excluded from the feed until a GTIN appears).
 *   - MAINTAIN existing rows: refresh price/stock; `manualLock` rows are skipped by the bulk SQL.
 *   - LOST OFFER (asks→0 or size removed from payload): stock set to 0, price preserved
 *     (stock is the single control — 0 ⇒ not offered anywhere; Shopify qty follows via the buffer).
 *
 * Assumes `KickDBVariant` rows for this product were already upserted by the caller (route) so the
 * mapping can attach `kickdbVariantId`.
 */
export async function ingestStxFromRawPayload(
  rawPayload: any,
  kickdbProductId: string,
  options?: { skipZeroStock?: boolean; skipShopifyPriceSync?: boolean }
): Promise<StxIngestResult> {
  const payload = withOfficialGtins(rawPayload);
  const startedAt = Date.now();
  const now = new Date();
  const cleanId = String(kickdbProductId ?? "").trim();
  const empty: StxIngestResult = {
    offeredVariants: 0,
    created: 0,
    updated: 0,
    stockZeroed: 0,
    mappingsInserted: 0,
    mappingsUpdated: 0,
    durationMs: Date.now() - startedAt,
  };
  if (!cleanId) return empty;

  const parsed = extractOfferedRowsKeepNoGtin(payload, cleanId);
  const remappedResult = await remapRowsToExistingProviderKeyGtin(parsed);
  const rows = remappedResult.rows as IngestParsedRow[];
  const eligibleIds = new Set(rows.map((r) => r.supplierVariantId));
  // LEGO/force-import used to skip zeroing and left stale stock>0 when asks hit 0.
  // Same rule for everyone: no usable ask (express or standard) → stock 0.
  const skipZeroStock = options?.skipZeroStock === true;

  for (const row of rows) {
    assertMappingIntegrity({
      supplierVariantId: row.supplierVariantId,
      gtin: row.gtin,
      providerKey: row.providerKey,
      status: row.gtin ? "SUPPLIER_GTIN" : "PENDING_GTIN",
    });
  }

  // CREATE missing rows (ON CONFLICT DO NOTHING), then MAINTAIN existing (skips manualLock).
  let created = 0;
  for (const batch of chunkArray(rows, 500)) {
    created += await bulkInsertSupplierVariants(batch, now);
  }
  let updated = 0;
  for (const batch of chunkArray(rows, 500)) {
    updated += await bulkUpdateSupplierVariants(batch, now, { updateGtinWhenProvided: true });
  }

  // LOST OFFER: zero stock (keep price) for rows no longer offered — via mapping and via payload ids.
  const stockZeroedMapped = await zeroStockForStxVariantsNotInEligibleBatch(cleanId, eligibleIds, now, {
    skip: skipZeroStock,
  });
  const stockZeroedPayload = await zeroStockForPayloadStxVariantsNotInEligibleBatch(
    payload,
    eligibleIds,
    now,
    { skip: skipZeroStock }
  );

  // Mappings need the DB `KickDBVariant.id` (route already upserted these rows).
  const externalIds = Array.from(
    new Set(rows.map((r) => r.kickdbVariantExternalId).filter((id): id is string => Boolean(id)))
  );
  const kvRows =
    externalIds.length > 0
      ? await prisma.kickDBVariant.findMany({
          where: { kickdbVariantId: { in: externalIds } },
          select: { id: true, kickdbVariantId: true },
        })
      : [];
  const kvIdByExternal = new Map(kvRows.map((k) => [String(k.kickdbVariantId), k.id]));

  const mappingRows = rows.map((row) => ({
    supplierVariantId: row.supplierVariantId,
    gtin: row.gtin,
    providerKey: row.providerKey,
    status: row.gtin ? "SUPPLIER_GTIN" : "PENDING_GTIN",
    kickdbVariantId: kvIdByExternal.get(row.kickdbVariantExternalId) ?? null,
  }));
  const mappingRes = await bulkUpsertVariantMappings(mappingRows, now, {
    doNotDowngradeFromMatched: true,
    onlySetPendingIfMissing: true,
  });

  const stockZeroed = stockZeroedMapped + stockZeroedPayload;

  const supplierVariantIds = rows.map((r) => r.supplierVariantId).filter(Boolean);
  if (options?.skipShopifyPriceSync !== true && supplierVariantIds.length > 0) {
    try {
      const shopifyPlan = await runPlannedShopifyStxPriceSyncForSupplierVariantIds(
        supplierVariantIds
      );
      if (shopifyPlan.hadMappingFailures) {
        await bumpKickdbRawFetchedAtForPythonRetry(cleanId);
      }
      if (shopifyPlan.needsPush > 0 || shopifyPlan.shopify.synced > 0) {
        console.info("[galaxus][ingest:stx-raw-payload] shopify price plan", {
          kickdbProductId: cleanId,
          offered: shopifyPlan.offered,
          needsPush: shopifyPlan.needsPush,
          unchanged: shopifyPlan.unchanged,
          synced: shopifyPlan.shopify.synced,
          skipped: shopifyPlan.shopify.skipped,
          failed: shopifyPlan.shopify.failed,
          pythonRetryBump: shopifyPlan.hadMappingFailures,
        });
      }
    } catch (err) {
      console.warn("[galaxus][ingest:stx-raw-payload] shopify price sync failed", {
        kickdbProductId: cleanId,
        err,
      });
      await bumpKickdbRawFetchedAtForPythonRetry(cleanId).catch(() => undefined);
    }
  }

  // Galaxus offer/stock used to update only from cron stx-refresh waves. SSE already
  // wrote SupplierVariant + Shopify here, so Digitec kept yesterday's sell for hours
  // (2026-10-29: 8h33m stx-refresh gap → Ugg/Ja/ASICS sold below live buy). Debounced
  // patch+push shares the same path as sync:stx-price-stock.
  if (created > 0 || updated > 0 || stockZeroed > 0) {
    scheduleStxRefreshMarketplaceFeedPush(supplierVariantIds);
  }

  await rememberExpressShelfStandardAsksFromPayload(payload).catch((err) => {
    console.warn("[galaxus][express-shelf-lock] standard asks note failed", err);
  });

  const durationMs = Date.now() - startedAt;
  if (created > 0 || updated > 0 || stockZeroed > 0 || mappingRes.inserted > 0) {
    const counts = {
      offered: rows.length,
      created,
      updated,
      stockZeroed,
      mappingsInserted: mappingRes.inserted,
      mappingsUpdated: mappingRes.updated,
      remappedToCanonical: remappedResult.remapped,
      feedScheduled: created > 0 || updated > 0 || stockZeroed > 0,
      durationMs,
    };
    if (INGEST_LOG_EACH) {
      console.info(`[galaxus][ingest:stx-raw-payload] done ${JSON.stringify({ kickdbProductId: cleanId, ...counts })}`);
    }
    // One line per 200 products / 60 s instead of 11 lines per product (≈200k lines a day).
    const batch = ingestLogBatch.add(counts);
    if (batch) console.info(`[galaxus][ingest:stx-raw-payload] batch ${JSON.stringify(batch)}`);
  }

  return {
    offeredVariants: rows.length,
    created,
    updated,
    stockZeroed,
    mappingsInserted: mappingRes.inserted,
    mappingsUpdated: mappingRes.updated,
    durationMs,
  };
}

async function removeMissingOrIneligibleStxVariants(activeSupplierVariantIds: string[]) {
  if (activeSupplierVariantIds.length === 0) {
    const removed = await prisma.supplierVariant.deleteMany({
      where: {
        supplierVariantId: { startsWith: STX_PREFIX },
        manualLock: { not: true },
      },
    });
    return removed.count;
  }
  const existing = await prisma.supplierVariant.findMany({
    where: { supplierVariantId: { startsWith: STX_PREFIX } },
    select: { supplierVariantId: true },
  });
  const active = new Set(activeSupplierVariantIds);
  const missing = existing
    .map((row) => row.supplierVariantId)
    .filter((supplierVariantId) => !active.has(supplierVariantId));
  let removed = 0;
  for (const batch of chunkArray(missing, 500)) {
    const result = await prisma.supplierVariant.deleteMany({
      where: {
        supplierVariantId: { in: batch },
        manualLock: { not: true },
      },
    });
    removed += result.count;
  }
  return removed;
}

export async function runStxSync(options: StxSyncOptions = {}): Promise<StxSyncResult> {
  const startedAt = Date.now();
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const limitProducts = options.limitProducts ? Math.max(1, options.limitProducts) : null;
  const now = new Date();

  const products = await (prisma as any).kickDBProduct.findMany({
    select: { kickdbProductId: true, urlKey: true },
    where: { notFound: false },
    orderBy: { updatedAt: "desc" },
    ...(limitProducts ? { take: limitProducts } : {}),
  });

  const limit = createLimiter(concurrency);
  let processedProducts = 0;
  let processedVariants = 0;
  const parsedRows: ParsedStxRow[] = [];

  await Promise.all(
    products.map((row: any) =>
      limit(async () => {
        const dbProductId = String(row?.kickdbProductId ?? "").trim();
        const fetchId = kickdbStockxFetchId(row);
        if (!dbProductId || !fetchId) return;
        let payload: any;
        try {
          const res = await fetchStockxProductByIdOrSlugRaw(fetchId);
          payload = res.product;
        } catch {
          return;
        }
        processedProducts += 1;
        const variants = Array.isArray(payload?.variants) ? payload.variants : [];
        const productAskMedian = stxProductAskMedian(variants);
        const supplierBrand = pickString(payload?.brand);
        const supplierProductName = pickString(payload?.title, payload?.primary_title, payload?.secondary_title);
        const images = pickImages(payload);
        const supplierSkuFallback =
          pickString(payload?.sku, payload?.model, payload?.slug, payload?.id) ?? `${STX_PREFIX}${dbProductId}`;

        for (const variant of variants) {
          processedVariants += 1;
          const variantId = pickString(variant?.id);
          if (!variantId) continue;

          const gtinRaw = pickString(extractVariantGtin(variant));
          const gtin = gtinRaw && validateGtin(gtinRaw) ? gtinRaw : null;
          if (!gtin) continue;

          const forceImport = allowsStxStandardImport(
            payload,
            pickString(payload?.slug, payload?.url_key, payload?.urlKey, row?.urlKey)
          );
          const lanes = buildStxDualPriceFields(variant, payload, supplierProductName, {
            forceImport,
            slug: pickString(payload?.slug, payload?.url_key, payload?.urlKey, row?.urlKey),
            productAskMedian,
          });
          if (!lanes) continue;

          const supplierVariantId = `${STX_PREFIX}${variantId}`;
          const providerKey = buildProviderKey(gtin, supplierVariantId);
          if (!providerKey) continue;

          parsedRows.push({
            supplierVariantId,
            supplierSku: supplierSkuFallback,
            providerKey,
            gtin,
            price: lanes.price,
            stock: lanes.stock,
            sizeRaw: pickSizeRawEuFirst(variant),
            supplierBrand,
            supplierProductName,
            images,
            leadTimeDays: null,
            deliveryType: lanes.deliveryType,
            suggestedRetailPriceInclVat: lanes.suggestedRetailPriceInclVat,
            standardBuyPrice: lanes.standardBuyPrice,
            expressBuyPrice: lanes.expressBuyPrice,
            standardSuggestedRetailPriceInclVat: lanes.standardSuggestedRetailPriceInclVat,
            lanesEvaluated: true,
          });
        }
      })
    )
  );

  const dedupBySupplierVariantId = new Map<string, (typeof parsedRows)[number]>();
  for (const row of parsedRows) {
    dedupBySupplierVariantId.set(row.supplierVariantId, row);
  }
  const remappedRowsResult = await remapRowsToExistingProviderKeyGtin(Array.from(dedupBySupplierVariantId.values()));
  const rows = remappedRowsResult.rows;

  for (const row of rows) {
    assertMappingIntegrity({
      supplierVariantId: row.supplierVariantId,
      gtin: row.gtin,
      providerKey: row.providerKey,
      status: "SUPPLIER_GTIN",
    });
  }

  let created = 0;
  let updated = 0;
  for (const batch of chunkArray(rows, 500)) {
    created += await bulkInsertSupplierVariants(batch, now);
  }
  for (const batch of chunkArray(rows, 500)) {
    updated += await bulkUpdateSupplierVariants(batch, now, { updateGtinWhenProvided: true });
  }

  const mappingRows = rows.map((row) => ({
    supplierVariantId: row.supplierVariantId,
    gtin: row.gtin,
    providerKey: row.providerKey,
    status: "SUPPLIER_GTIN",
  }));
  let mappingInserted = 0;
  let mappingUpdated = 0;
  for (const batch of chunkArray(mappingRows, 500)) {
    const result = await bulkUpsertVariantMappings(batch, now, {
      doNotDowngradeFromMatched: true,
      onlySetPendingIfMissing: true,
    });
    mappingInserted += result.inserted;
    mappingUpdated += result.updated;
  }

  const forceProtectedIds = await listForceImportStxSupplierVariantIds();
  const activeSupplierVariantIds = new Set([
    ...rows.map((row) => row.supplierVariantId),
    ...forceProtectedIds,
  ]);
  const removedMissingOrIneligible = await removeMissingOrIneligibleStxVariants([
    ...activeSupplierVariantIds,
  ]);

  const durationMs = Date.now() - startedAt;
  console.info("[galaxus][sync:stx] done", {
    productsSeen: products.length,
    processedProducts,
    processedVariants,
    eligibleRows: rows.length,
    insertedCount: created,
    updatedCount: updated,
    mappingInserted,
    mappingUpdated,
    remappedToExistingGtinRow: remappedRowsResult.remapped,
    removedMissingOrIneligible,
    durationMs,
  });

  return {
    processedProducts,
    processedVariants,
    created,
    updated,
    mappingInserted,
    mappingUpdated,
    removedMissingOrIneligible,
    durationMs,
  };
}

/**
 * Price refresh writes a newly found barcode onto SupplierVariant
 * (`gtin = COALESCE(existing, incoming)`) but used to leave VariantMapping at
 * PENDING_GTIN with a null gtin. The Galaxus feed only reads the mapping, so
 * those sizes never entered the price file.
 * Copy the variant barcode onto the mapping when the provider key already is
 * STX_{gtin} and no other variant owns that key.
 */
/**
 * The refresh itself already upserts SUPPLIER_GTIN mappings for every row it writes with a
 * barcode, so this sweep only repairs backlog / out-of-band writes. Its query scans all ~525k
 * PENDING_GTIN mappings with one SupplierVariant index probe each (~42 s cold, ~5 s warm,
 * 200 MB of reads) and returns nothing once the backlog is drained — yet it ran at the start of
 * EVERY refresh. Re-sweep only after this interval, or immediately while a sweep still finds work.
 */
export const PROMOTE_PENDING_SWEEP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastPromoteSweepAtMs = 0;
let lastPromoteSweepFoundWork = true;

export function __resetPromotePendingSweepThrottle(): void {
  lastPromoteSweepAtMs = 0;
  lastPromoteSweepFoundWork = true;
}

export async function promotePendingStxMappingsThatAlreadyHaveGtin(
  now = new Date(),
  opts: { force?: boolean } = {}
): Promise<number> {
  const nowMs = now.getTime();
  if (
    !opts.force &&
    !lastPromoteSweepFoundWork &&
    nowMs - lastPromoteSweepAtMs < PROMOTE_PENDING_SWEEP_MIN_INTERVAL_MS
  ) {
    return 0;
  }
  const total = await sweepPromotePendingStxMappings(now);
  lastPromoteSweepAtMs = nowMs;
  lastPromoteSweepFoundWork = total > 0;
  return total;
}

async function sweepPromotePendingStxMappings(now: Date): Promise<number> {
  let total = 0;
  // Hard stop so a logic bug cannot spin. 2_000 * 500 covers the historical backlog.
  for (let batch = 0; batch < 2000; batch++) {
    const updated = await prisma.$executeRaw`
      WITH todo AS (
        SELECT m."id", v."gtin" AS gtin, v."providerKey" AS provider_key
        FROM "VariantMapping" AS m
        JOIN "SupplierVariant" AS v ON v."supplierVariantId" = m."supplierVariantId"
        WHERE m."status" = 'PENDING_GTIN'
          AND (m."gtin" IS NULL OR btrim(m."gtin") = '')
          AND v."supplierVariantId" LIKE 'stx_%'
          AND v."gtin" ~ '^[0-9]{8}$|^[0-9]{12,14}$'
          AND v."providerKey" = 'STX_' || v."gtin"
          AND NOT EXISTS (
            SELECT 1
            FROM "SupplierVariant" AS other
            WHERE other."providerKey" = v."providerKey"
              AND other."supplierVariantId" <> v."supplierVariantId"
          )
        LIMIT 500
      )
      UPDATE "VariantMapping" AS m
      SET
        "gtin" = todo.gtin,
        "providerKey" = todo.provider_key,
        "status" = 'SUPPLIER_GTIN',
        "updatedAt" = ${now}
      FROM todo
      WHERE m."id" = todo."id"
    `;
    const n = Number(updated) || 0;
    total += n;
    if (n < 500) break;
  }
  return total;
}

/**
 * pckt mode: the change-feed worker already refreshes every product pckt touched, so the
 * Galaxus shard only catches products no wave has named for PCKT_STALE_REFRESH_HOURS
 * (delisted, dormant, or missed pages): stalest first, 20 products per 0.4 credit, absent
 * ones verified in full (404 → notFound → stock 0 everywhere).
 */
async function runStxPriceStockRefreshViaPckt(limitProducts: number, startedAt: number): Promise<StxSyncResult> {
  const staleHours = Math.max(1, Number(process.env.PCKT_STALE_REFRESH_HOURS ?? 20));
  const rows = await (stxDb() as any).$queryRawUnsafe(
    `SELECT "kickdbProductId" AS id FROM "KickDBProduct"
     WHERE COALESCE("notFound", false) = false
       AND ("lastFetchedAt" IS NULL OR "lastFetchedAt" < NOW() - ($1::float * INTERVAL '1 hour'))
     ORDER BY "lastFetchedAt" ASC NULLS FIRST
     LIMIT $2::int`,
    staleHours,
    limitProducts
  ) as Array<{ id: string }>;
  const ids = rows.map((r) => r.id);
  const { refreshStxPricesViaPckt } = await import("@/pckt/refresh");
  const res = ids.length > 0 ? await refreshStxPricesViaPckt(ids, { minAgeHours: 0 }) : null;
  const result: StxSyncResult = {
    failedProductIds: res?.failedProductIds ?? [],
    processedProducts: res?.processedProducts ?? 0,
    processedVariants: res?.processedVariants ?? 0,
    created: 0,
    updated: res?.updated ?? 0,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    stockZeroed: res?.stockZeroed ?? 0,
    productsSeen: ids.length,
    durationMs: Date.now() - startedAt,
  };
  console.info("[galaxus][sync:stx-price-stock] done (pckt stale shard)", { staleHours, batchLimit: limitProducts, ...result, failedProductIds: result.failedProductIds?.length ?? 0 });
  return result;
}

export async function runStxPriceStockRefresh(options: StxSyncOptions = {}): Promise<StxSyncResult> {
  const startedAt = Date.now();
  const concurrency = Math.max(1, options.concurrency ?? readStxRefreshConcurrency());
  // Always shard unless caller passes an explicit limit (incl. Infinity via huge number).
  const limitProducts = Math.max(1, options.limitProducts ?? readStxRefreshProductBatch());
  const now = new Date();
  const db = stxDb() as any;
  // A statement timeout here used to kill the whole refresh (2026-12-06); the promotion is
  // a courtesy, the refresh is the job.
  let promotedPendingGtin = 0;
  try {
    promotedPendingGtin = await promotePendingStxMappingsThatAlreadyHaveGtin(now);
  } catch (err: unknown) {
    console.warn("[galaxus][sync:stx-price-stock] pending-mapping promotion skipped", err instanceof Error ? err.message : err);
  }
  if (stxDataSource() === "pckt") {
    return runStxPriceStockRefreshViaPckt(limitProducts, startedAt);
  }
  if (promotedPendingGtin > 0) {
    console.info("[galaxus][sync:stx-price-stock] promoted pending mappings that already had a GTIN", {
      promotedPendingGtin,
    });
  }

  // Focus brands in stock and older than 48h take the shard first.
  // Whatever is left stays stalest-first so the whole catalog still rotates (~32h at 8k/h).
  let focus: Awaited<ReturnType<typeof loadFocusBrandOverdueProducts>> = [];
  try {
    focus = await loadFocusBrandOverdueProducts(limitProducts, now);
  } catch (err: unknown) {
    console.warn(
      "[galaxus][sync:stx-price-stock] focus lane failed, stalest-only",
      err instanceof Error ? err.message : err
    );
  }
  const need = Math.max(0, limitProducts - focus.length);
  const focusIds = focus.map((row) => row.kickdbProductId);
  const rest =
    need > 0
      ? await db.kickDBProduct.findMany({
          select: { kickdbProductId: true, urlKey: true },
          where: {
            notFound: false,
            ...(focusIds.length > 0 ? { kickdbProductId: { notIn: focusIds } } : {}),
          },
          orderBy: [
            { lastFetchedAt: { sort: "asc", nulls: "first" } },
            { updatedAt: "asc" },
          ],
          take: need,
        })
      : [];
  const products = mergeStxRefreshTargets(
    focus,
    rest.map((row: { kickdbProductId?: string | null; urlKey?: string | null }) => ({
      kickdbProductId: String(row.kickdbProductId ?? ""),
      urlKey: row.urlKey ?? null,
    })),
    limitProducts
  );

  const limit = createLimiter(concurrency);
  let processedProducts = 0;
  let processedVariants = 0;
  let stockZeroed = 0;
  let shopifySoldoutZeroed = 0;
  let shopifyStockRestored = 0;
  let remappedToCanonical = 0;
  let updated = 0;
  let mappingsPromoted = 0;
  const dirtySupplierVariantIds = new Set<string>();
  /** Flush DB writes every wave so a mid-shard crash keeps progress. */
  const WAVE = 400;

  for (const wave of chunkArray(products, WAVE)) {
    const waveResults = await Promise.all(
      wave.map((row: any) =>
        limit(async (): Promise<{
          dbProductId: string | null;
          processedProducts: number;
          processedVariants: number;
          rows: ParsedStxRow[];
          stockZeroed: number;
          shopifySoldoutZeroed: number;
          shopifyStockRestored: number;
          remapped: number;
        }> => {
          const empty = {
            dbProductId: null as string | null,
            processedProducts: 0,
            processedVariants: 0,
            rows: [] as ParsedStxRow[],
            stockZeroed: 0,
            shopifySoldoutZeroed: 0,
            shopifyStockRestored: 0,
            remapped: 0,
          };
          const dbProductId = String(row?.kickdbProductId ?? "").trim();
          const fetchId = kickdbStockxFetchId(row);
          if (!dbProductId || !fetchId) return empty;
          let payload: any;
          try {
            const res = await fetchStockxProductByIdOrSlugRaw(fetchId);
            payload = res.product;
          } catch {
            // Rotate past permanent KickDB failures; still mark as touched below.
            return { ...empty, dbProductId };
          }
          const remappedResult = await parseStxRefreshRows(payload, dbProductId);
          const rows = remappedResult.rows;
          const eligibleIds = new Set(rows.map((r) => r.supplierVariantId));
          const zeroed = await zeroStockForStxVariantsNotInEligibleBatch(
            dbProductId,
            eligibleIds,
            now
          );
          const shopify = await syncShopifyStockAfterRefresh(dbProductId, payload, rows, zeroed);
          return {
            dbProductId,
            processedProducts: 1,
            processedVariants: rows.length,
            rows,
            stockZeroed: zeroed,
            shopifySoldoutZeroed: shopify.zeroed,
            shopifyStockRestored: shopify.restored,
            remapped: remappedResult.remapped,
          };
        })
      )
    );

    const waveRows: ParsedStxRow[] = [];
    for (const c of waveResults) {
      processedProducts += c.processedProducts;
      processedVariants += c.processedVariants;
      stockZeroed += c.stockZeroed;
      shopifySoldoutZeroed += c.shopifySoldoutZeroed;
      shopifyStockRestored += c.shopifyStockRestored;
      remappedToCanonical += c.remapped;
      waveRows.push(...c.rows);
    }

    const dedup = new Map<string, ParsedStxRow>();
    for (const row of waveRows) dedup.set(row.supplierVariantId, row);
    for (const batch of chunkArray(Array.from(dedup.values()), 500)) {
      for (const row of batch) dirtySupplierVariantIds.add(row.supplierVariantId);
      updated += await bulkUpdateSupplierVariants(batch.map(stxVariantSyncPatch), now, {
        updateGtinWhenProvided: false,
      });
      const mappingRows = batch
        .filter((row) => row.gtin && row.providerKey)
        .map((row) => ({
          supplierVariantId: row.supplierVariantId,
          gtin: row.gtin,
          providerKey: row.providerKey,
          status: "SUPPLIER_GTIN",
        }));
      if (mappingRows.length > 0) {
        const mapped = await bulkUpsertVariantMappings(mappingRows, now, {
          doNotDowngradeFromMatched: true,
          onlySetPendingIfMissing: true,
        });
        mappingsPromoted += mapped.inserted + mapped.updated;
      }
    }
    // Persist cursor after each wave so retries skip already-rotated products.
    await bumpKickdbLastFetchedAt(
      waveResults.map((c) => c.dbProductId).filter((id): id is string => Boolean(id)),
      now
    );
  }

  if (dirtySupplierVariantIds.size > 0) {
    scheduleStxRefreshMarketplaceFeedPush(Array.from(dirtySupplierVariantIds));
  }

  const durationMs = Date.now() - startedAt;
  console.info("[galaxus][sync:stx-price-stock] done", {
    productsSeen: products.length,
    batchLimit: limitProducts,
    concurrency,
    processedProducts,
    processedVariants,
    updatedCount: updated,
    mappingsPromoted,
    promotedPendingGtin,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    remappedToCanonical,
    galaxusFeedDirtyKeys: dirtySupplierVariantIds.size,
    durationMs,
  });

  return {
    processedProducts,
    processedVariants,
    created: 0,
    updated,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    productsSeen: products.length,
    durationMs,
  };
}

/**
 * Same as one product in `runStxPriceStockRefresh`, but keyed by StockX slug / `urlKey`.
 * Resolves `KickDBProduct` in DB so `zeroStockForStxVariantsNotInEligibleBatch` uses the real `kickdbProductId`
 * while `fetchStockxProductByIdOrSlugRaw` still prefers `urlKey` when stored (slug vs UUID freshness).
 */
export async function refreshStxProductByUrlKey(urlKey: string): Promise<StxSyncResult> {
  const slug = String(urlKey ?? "").trim();
  if (!slug) {
    throw new Error("refreshStxProductByUrlKey: empty urlKey");
  }
  const startedAt = Date.now();
  const now = new Date();

  const row = await prisma.kickDBProduct.findFirst({
    where: {
      OR: [{ urlKey: slug }, { kickdbProductId: slug }],
      notFound: false,
    },
    select: { kickdbProductId: true, urlKey: true },
  });

  const dbProductId = row ? String(row.kickdbProductId ?? "").trim() : "";
  const fetchId = row ? kickdbStockxFetchId(row) : slug;

  console.info("[galaxus][sync:stx-urlkey] start", {
    urlKey: slug,
    dbMatched: Boolean(row),
    kickdbProductId: row?.kickdbProductId ?? null,
    fetchId,
  });

  let payload: any;
  try {
    const res = await fetchStockxProductByIdOrSlugRaw(fetchId);
    payload = res.product;
  } catch (err) {
    console.warn("[galaxus][sync:stx-urlkey] fetch failed", { fetchId, err });
    return {
      processedProducts: 0,
      processedVariants: 0,
      created: 0,
      updated: 0,
      mappingInserted: 0,
      mappingUpdated: 0,
      removedMissingOrIneligible: 0,
      stockZeroed: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const remappedResult = await parseStxRefreshRows(payload, dbProductId || slug);
  const rows = remappedResult.rows;
  const eligibleIds = new Set(rows.map((r) => r.supplierVariantId));
  const stockZeroed =
    dbProductId.length > 0
      ? await zeroStockForStxVariantsNotInEligibleBatch(dbProductId, eligibleIds, now)
      : 0;
  const { zeroed: shopifySoldoutZeroed, restored: shopifyStockRestored } = await syncShopifyStockAfterRefresh(
    dbProductId,
    payload,
    rows,
    stockZeroed
  );

  let updated = 0;
  for (const batch of chunkArray(rows, 500)) {
    updated += await bulkUpdateSupplierVariants(
      batch.map(stxVariantSyncPatch),
      now,
      { updateGtinWhenProvided: false }
    );
  }

  if (rows.length > 0) {
    scheduleStxRefreshMarketplaceFeedPush(rows.map((r) => r.supplierVariantId));
  }

  const gtins = rows.map((r) => r.gtin).filter((g): g is string => Boolean(g));
  if (gtins.length > 0) {
    try {
      const shopifySync = await syncShopifyStxPricesForGtins(gtins);
      console.info("[galaxus][sync:stx-urlkey] shopify prices", { urlKey: slug, ...shopifySync });
    } catch (err) {
      console.warn("[galaxus][sync:stx-urlkey] shopify price sync failed", { urlKey: slug, err });
    }
  }

  const durationMs = Date.now() - startedAt;
  console.info("[galaxus][sync:stx-urlkey] done", {
    urlKey: slug,
    processedProducts: 1,
    processedVariants: rows.length,
    eligibleRows: rows.length,
    updated,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    remappedToCanonical: remappedResult.remapped,
    durationMs,
  });

  return {
    processedProducts: 1,
    processedVariants: rows.length,
    created: 0,
    updated,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    durationMs,
  };
}

export async function refreshStxProductsByKickdbProductIds(
  productIds: string[],
  options: { concurrency?: number; skipMarketplaceFeedPush?: boolean; pcktMinAgeHours?: number } = {}
): Promise<StxSyncResult> {
  if (stxDataSource() === "pckt") {
    // 20 products per call on pckt.sh; the ingest schedules the Galaxus feed push itself.
    // Products fetched since the last pckt wave are skipped (same cached data).
    const { refreshStxPricesViaPckt } = await import("@/pckt/refresh");
    return refreshStxPricesViaPckt(productIds, { minAgeHours: options.pcktMinAgeHours });
  }
  const startedAt = Date.now();
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const skipMarketplaceFeedPush = Boolean(options.skipMarketplaceFeedPush);
  const now = new Date();

  const cleanIds = Array.from(
    new Set(productIds.map((id) => String(id ?? "").trim()).filter((id) => id.length > 0))
  );
  const kickRows =
    cleanIds.length === 0
      ? []
      : await prisma.kickDBProduct.findMany({
          where: { kickdbProductId: { in: cleanIds } },
          select: { kickdbProductId: true, urlKey: true },
        });
  const kickRowByExternalId = new Map(
    kickRows.map((p) => [String(p.kickdbProductId ?? "").trim(), p])
  );

  const limit = createLimiter(concurrency);
  const parsedRows: ParsedStxRow[] = [];
  const failedProductIds: string[] = [];

  const chunks = await Promise.all(
    productIds.map((productId) =>
      limit(async (): Promise<{
        processedProducts: number;
        processedVariants: number;
        rows: ParsedStxRow[];
        stockZeroed: number;
        shopifySoldoutZeroed: number;
        shopifyStockRestored: number;
        remapped: number;
      }> => {
        const empty = {
          processedProducts: 0,
          processedVariants: 0,
          rows: [],
          stockZeroed: 0,
          shopifySoldoutZeroed: 0,
          shopifyStockRestored: 0,
          remapped: 0,
        };
        const cleanId = String(productId ?? "").trim();
        if (!cleanId) return empty;
        const kickRow = kickRowByExternalId.get(cleanId);
        const fetchId = kickRow ? kickdbStockxFetchId(kickRow) : cleanId;
        let payload: any;
        try {
          const res = await fetchStockxProductByIdOrSlugRaw(fetchId);
          payload = res.product;
        } catch {
          failedProductIds.push(cleanId);
          return empty;
        }
        const remappedResult = await parseStxRefreshRows(payload, cleanId);
        const rows = remappedResult.rows;
        const eligibleIds = new Set(rows.map((r) => r.supplierVariantId));
        const stockZeroed = await zeroStockForStxVariantsNotInEligibleBatch(
          cleanId,
          eligibleIds,
          now
        );
        const shopify = await syncShopifyStockAfterRefresh(cleanId, payload, rows, stockZeroed);
        return {
          processedProducts: 1,
          processedVariants: rows.length,
          rows,
          stockZeroed,
          shopifySoldoutZeroed: shopify.zeroed,
          shopifyStockRestored: shopify.restored,
          remapped: remappedResult.remapped,
        };
      })
    )
  );

  let processedProducts = 0;
  let processedVariants = 0;
  let stockZeroed = 0;
  let shopifySoldoutZeroed = 0;
  let shopifyStockRestored = 0;
  let remappedToCanonical = 0;
  for (const c of chunks) {
    processedProducts += c.processedProducts;
    processedVariants += c.processedVariants;
    stockZeroed += c.stockZeroed;
    shopifySoldoutZeroed += c.shopifySoldoutZeroed;
    shopifyStockRestored += c.shopifyStockRestored;
    remappedToCanonical += c.remapped ?? 0;
    parsedRows.push(...c.rows);
  }

  const dedupBySupplierVariantId = new Map<string, ParsedStxRow>();
  for (const row of parsedRows) {
    dedupBySupplierVariantId.set(row.supplierVariantId, row);
  }
  const rows = Array.from(dedupBySupplierVariantId.values());

  let updated = 0;
  for (const batch of chunkArray(rows, 500)) {
    updated += await bulkUpdateSupplierVariants(
      batch.map(stxVariantSyncPatch),
      now,
      { updateGtinWhenProvided: false }
    );
  }

  if (rows.length > 0 && !skipMarketplaceFeedPush) {
    scheduleStxRefreshMarketplaceFeedPush(rows.map((r) => r.supplierVariantId));
  }

  const durationMs = Date.now() - startedAt;
  console.info("[galaxus][sync:stx-targeted] done", {
    productsSeen: productIds.length,
    processedProducts,
    processedVariants,
    eligibleRows: rows.length,
    updated,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    remappedToCanonical,
    skipMarketplaceFeedPush,
    durationMs,
  });

  return {
    processedProducts,
    processedVariants,
    created: 0,
    updated,
    mappingInserted: 0,
    mappingUpdated: 0,
    removedMissingOrIneligible: 0,
    failedProductIds,
    stockZeroed,
    shopifySoldoutZeroed,
    shopifyStockRestored,
    durationMs,
  };
}

