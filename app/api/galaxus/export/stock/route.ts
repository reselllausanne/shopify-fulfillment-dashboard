import { NextResponse } from "next/server";
import { loadPublishableWarehouseKeys } from "@/lib/warehouseCatalog/publishable";
import { loadWarehouseCarriedStxKeys } from "@/galaxus/exports/stxFeedGate";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { prisma } from "@/app/lib/prisma";
import { toCsv } from "@/galaxus/exports/csv";
import {
  accumulateBestCandidates,
  createOrderIndependentGtinElection,
  filterExportCandidates,
} from "@/galaxus/exports/gtinSelection";
import { isFeedHeapScanEnabled, scanFeedMappingsInHeapOrder } from "@/galaxus/exports/feedHeapScan";
import {
  applyListingAliasToCandidates,
  loadGalaxusListingIdentities,
} from "@/galaxus/exports/listingAlias";
import {
  buildGalaxusAlternativeStockRows,
  filterAlternativeProducts,
  loadAlternativeProductsForExport,
} from "@/galaxus/exports/alternative";
import {
  buildFeedMappingsWhere,
  buildFeedMappingsWhereSql,
  createTrmFeedExclusionStats,
  recordTrmFeedExclusion,
  totalTrmFeedExclusions,
  trmFeedExclusionsHeaderValue,
} from "@/galaxus/exports/trmExport";
import { PARTNER_KEY_SELECT, partnerKeysLowerSet } from "@/galaxus/exports/partnerPricing";
import { attachAvailableStock } from "@/inventory/availableStock";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import {
  expressShelfPublishedStock,
  readExpressShelfStandardAsks,
  resolveExpressShelfFeed,
} from "@/galaxus/stx/expressShelfLock";
import { isStxMarketplacePublishableDeliveryType } from "@/galaxus/stx/variantPriceLanes";
import {
  isPhysicalMergeEnabled,
  mergePhysicalWithDropship,
  type PhysicalStockMap,
  type PhysicalStockRow,
} from "@/shopify/inventory/physicalAvailability";
import { loadGalaxusPhysicalStockByGtin } from "@/lib/warehouseChannelStock/feedOverlay";
import { physicalAfterElection, assortmentBlockWithWarehouse, ownOfferBlockedForWarehouse } from "@/lib/warehouseChannelStock/feedRules";
import { resolveGalaxusRowPriceExVat } from "@/galaxus/exports/offerRowPrice";
import {
  formatGalaxusStockMoqFields,
  meetsGalaxusStockMoq,
  resolveGalaxusStockMoq,
} from "@/galaxus/exports/stockMoq";
import {
  isGalaxusCatalogReady,
  isXntFeedBlockedBrand,
  resolveGalaxusDirectDeliverySupported,
  isGalaxusStockZeroPushEnabled,
  shouldForceGalaxusStockZero,
} from "@/galaxus/exports/feedEligibility";
import { shouldForceDeadStockZero } from "@/galaxus/exports/deadSupplierKill";
import { findUnsafeStxOfferKeys } from "@/galaxus/exports/stxUnsafeOfferKeys";
import { shouldForceBaeStockZero } from "@/galaxus/exports/baeKill";
import { loadGalaxusBlockedKeys, zeroBlockedRows } from "@/galaxus/exports/channelBlock";
import {
  loadGalaxusDelistZeroEligibleKeys,
  shouldEmitGalaxusDelistZero,
} from "@/galaxus/exports/galaxusWasLiveKeys";
import {
  gtinCore,
  gtinCoreOfProviderKey,
  loadLiveGalaxusKeysBySupplierVariant,
  loadMasterSnapshotKeySet,
} from "@/galaxus/exports/gtinElection";
import {
  buildStxSizePriceMedianIndex,
  createGalaxusAssortmentStats,
  galaxusAssortmentBlockReasonForCandidate,
  warehousePairLiftsAssortmentBlock,
  galaxusAssortmentStatsHeaderValue,
} from "@/galaxus/exports/assortmentPolicy";
import {
  attachHasImageSignalToMappings,
  FEED_VARIANT_SELECT_GATE_NO_IMAGES,
} from "@/galaxus/exports/variantImagePresence";
import { isGalaxusGldSupplierLine } from "@/galaxus/warehouse/lineInventorySource";
import { galaxusStockWarehouseFields } from "@/galaxus/warehouse/delivery48h";
import { GALAXUS_STOCK_CSV_HEADERS } from "@/galaxus/exports/feedSnapshot";
import {
  loadGalaxusStockEvidence,
  resolveGalaxusEvidenceStock,
  usesGalaxusEvidenceStock,
} from "@/galaxus/exports/evidenceStock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Above this many STX gtins, read the (small) ETA table once instead of N/500 IN lookups. */
const STX_ETA_BULK_THRESHOLD = 2000;

type ExportRow = Record<string, string>;

function decimalToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return value.toString();
  return String(value);
}

function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function addDays(base: Date, days: number) {
  const result = new Date(base);
  result.setDate(result.getDate() + days);
  return result;
}

function businessDaysBetween(start: Date, end: Date): number {
  const startDate = new Date(start);
  const endDate = new Date(end);
  startDate.setHours(0, 0, 0, 0);
  endDate.setHours(0, 0, 0, 0);
  if (endDate <= startDate) return 0;
  let count = 0;
  const cursor = new Date(startDate);
  while (cursor <= endDate) {
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return Math.max(0, count - 1);
}

/** QuantityOnStock=0 row so Galaxus removes a previously published offer. */
function buildForceZeroStockRow(
  providerKey: string,
  supplierKey: string | null,
  supplierVariantId: string | null,
  manualNote: string | null = null
): ExportRow {
  return {
    ProviderKey: providerKey,
    QuantityOnStock: "0",
    RestockTime: "",
    RestockDate: "",
    ...formatGalaxusStockMoqFields(
      resolveGalaxusStockMoq({ supplierKey, supplierVariantId, providerKey, manualNote })
    ),
    TradeUnit: "",
    LogisticUnit: "",
    WarehouseCountry: "Switzerland",
    WarehouseId: "",
    DirectDeliverySupported: "0",
    DeliveryRouteId: "",
  };
}

export async function GET(request: Request) {
  // Per-phase timing so we can see where a full ~1M build spends its minutes
  // (pagination vs listing-alias vs availableStock vs rows) instead of guessing.
  const tStart = Date.now();
  const timing: Record<string, number> = {};
  const mark = (phase: string, from: number) => {
    timing[phase] = Date.now() - from;
    // Emit per-phase immediately so a run killed mid-build (deploy recreate) still
    // reveals where time goes — the end-of-route summary never prints otherwise.
    console.info("[GALAXUS][EXPORT][STOCK][PHASE]", {
      phase,
      ms: timing[phase],
      sinceStartMs: Date.now() - tStart,
    });
  };
  try {
    const { searchParams } = new URL(request.url);
    const all = ["1", "true", "yes"].includes((searchParams.get("all") ?? "").toLowerCase());
    const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 1000);
    const offset = Math.max(Number(searchParams.get("offset") ?? "0"), 0);
    const supplier = searchParams.get("supplier")?.trim();
  const providerKeys = (searchParams.get("providerKeys") ?? "")
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const mappingsWhere = buildFeedMappingsWhere(supplier, all);
  const providerKeyFilter = providerKeys.length > 0 ? { providerKey: { in: providerKeys } } : null;

  const headers = [...GALAXUS_STOCK_CSV_HEADERS];

  const rows: ExportRow[] = [];
  const skippedProviderKeys: string[] = [];
  const trmExclusionStats = createTrmFeedExclusionStats();
  const assortmentStats = { ...createGalaxusAssortmentStats(), alternative: 0 };
  let bestByGtin = new Map<string, any>();
  // Same-product candidates that lost the election (multi-supplier GTINs only, ~140k at full scale).
  const gtinLosers = new Map<
    string,
    { core: string; supplierVariantId: string | null; manualNote: string | null }
  >();
  const pageSize = all ? 5000 : limit;
  let currentOffset = all ? 0 : offset;
  let lastBatch = 0;
  let cursorId: string | null = null;
  const prismaAny = prisma as any;
  const partners = prismaAny.partner?.findMany
    ? await prismaAny.partner.findMany({ select: PARTNER_KEY_SELECT })
    : [];
  const galaxusPartnerKeysLower = partnerKeysLowerSet(partners);

  const kickdbVariantSelect = {
    product: {
      select: { name: true, brand: true, retailPrice: true },
    },
  };
  // Our warehouse rows (WHS_) go out only once Galaxus has their product (lib/warehouseCatalog/publishable.ts).
  const publishableWarehouseKeys = await loadPublishableWarehouseKeys();
  // StockX keys carrying our pairs go out at our price: the StockX over-500 rule does not drop them.
  const warehouseCarriedStxKeys = await loadWarehouseCarriedStxKeys();
  const electionOptions: Parameters<typeof accumulateBestCandidates>[2] = {
    keyBy: "gtin",
    normalizeGtinKey: true,
    publishableWarehouseKeys,
    warehouseCarriedStxKeys,
    requireProductName: false,
    // Must match master/catalog-ready: otherwise a cheaper no-image rival
    // (often NER) wins the GTIN, then isGalaxusCatalogReady drops it → GTIN empty.
    requireImage: true,
    preferInStock: true,
    galaxusPartnerKeysLower,
    onExclude: (payload) => {
      if (payload.supplierKey === "trm") {
        recordTrmFeedExclusion(trmExclusionStats, payload.reason);
      }
    },
    onLoser: (loser) => {
      const key = String(loser.providerKey ?? "").trim();
      const core = gtinCore(loser.gtin);
      if (!key || !core) return;
      gtinLosers.set(key, {
        core,
        supplierVariantId: loser.variant?.supplierVariantId ?? null,
        manualNote: loser.variant?.manualNote ?? null,
      });
    },
  };

  if (all && !supplier && providerKeys.length === 0 && isFeedHeapScanEnabled()) {
    // Full catalog: read every table once in physical order (see feedHeapScan.ts) instead of
    // ~530 random-IO pages; the election restores the id-desc winners and row order.
    const election = createOrderIndependentGtinElection(electionOptions);
    const scan = await scanFeedMappingsInHeapOrder({
      mappingsWhereSql: buildFeedMappingsWhereSql(supplier, all),
      kickdbVariantSelect,
      logTag: "[GALAXUS][EXPORT][STOCK]",
      onPage: async (mappings) => {
        await attachHasImageSignalToMappings(mappings);
        election.add(mappings);
      },
    });
    bestByGtin = election.finish();
    console.info("[GALAXUS][EXPORT][STOCK] heap scan done", { ...scan, gtins: bestByGtin.size });
  } else {
  do {
    const whereClause: Record<string, unknown> = all
      ? {
          ...mappingsWhere,
          ...(providerKeyFilter ? providerKeyFilter : {}),
          ...(cursorId ? { id: { lt: cursorId } } : {}),
        }
      : {
          ...mappingsWhere,
          ...(providerKeyFilter ? providerKeyFilter : {}),
        };
    const mappings: any[] = await prismaAny.variantMapping.findMany({
      where: whereClause,
      select: {
        id: true,
        gtin: true,
        updatedAt: true,
        supplierVariantId: true,
        supplierVariant: {
          select: FEED_VARIANT_SELECT_GATE_NO_IMAGES,
        },
        kickdbVariant: { select: kickdbVariantSelect },
      },
      orderBy: [{ id: "desc" }],
      take: pageSize,
      ...(all ? {} : { skip: currentOffset }),
    });
    await attachHasImageSignalToMappings(mappings);
    lastBatch = mappings.length;
    if (mappings.length > 0) {
      const last: any = mappings[mappings.length - 1];
      cursorId = last.id ?? null;
    }
    accumulateBestCandidates(mappings, bestByGtin, electionOptions);
    currentOffset += pageSize;
  } while (all && lastBatch === pageSize);
  }

  mark("paginate", tStart);
  const tAlias = Date.now();
  const candidates = Array.from(bestByGtin.values()).filter((candidate: any) => {
    const key = String(candidate?.providerKey ?? "");
    return Boolean(key);
  });
  const seenProviderKeys = new Set<string>();
  const uniqueCandidates = candidates.filter((candidate: any) => {
    const key = String(candidate?.providerKey ?? "");
    if (seenProviderKeys.has(key)) return false;
    seenProviderKeys.add(key);
    return true;
  });
  const { valid: filteredCandidates, invalidSupplierVariantIds } = filterExportCandidates(uniqueCandidates);
  if (invalidSupplierVariantIds.length > 0) {
    return NextResponse.json(
      {
        ok: false,
        error: "ProviderKey/GTIN invariant failed",
        supplierVariantIds: invalidSupplierVariantIds.slice(0, 50),
      },
      { status: 409 }
    );
  }

  // Remapped GTINs: keep updating the ProviderKey Galaxus already ingested (no re-ingest).
  const listingIdentities = await loadGalaxusListingIdentities(
    filteredCandidates.map((c: any) => ({
      supplierVariantId: c?.variant?.supplierVariantId ?? c?.mapping?.supplierVariantId,
      providerKey: c?.providerKey,
    }))
  );
  const { candidates: exportCandidates, supersededProviderKeys } = applyListingAliasToCandidates(
    filteredCandidates,
    listingIdentities
  );
  const pushZeroRowsEarly = isGalaxusStockZeroPushEnabled();
  // Delist zeros only when CLS still shows live stock AND last snapshot is not already 0.
  // Sticky re-zeros after a successful 0 push bloated stock to ~872k vs ~490k offer.
  let delistZeroEligibleKeys: Set<string> | null = null;
  let zeroSkippedNotEligible = 0;
  try {
    // Live patch (`providerKeys` filter): every key asked about below is one of the filter keys,
    // an alias-remapped candidate key, or a superseded key (alternatives are filtered by the
    // same providerKeys). Look only those up by index instead of scanning ~380k CLS rows and
    // the whole stock snapshot on each patch (~160M rows / 12 h of DB egress + 2 h of DB time).
    // Keys outside this scope fail open (emit zero) — never skip a needed delist.
    const delistScopeKeys =
      providerKeys.length > 0
        ? [
            ...providerKeys,
            ...supersededProviderKeys,
            ...exportCandidates.map((c: any) => String(c?.providerKey ?? "")),
          ]
        : null;
    delistZeroEligibleKeys = await loadGalaxusDelistZeroEligibleKeys(delistScopeKeys);
  } catch (err: any) {
    console.warn(
      "[GALAXUS][EXPORT][STOCK] delist-eligible key load failed — fail-open (emit all zeros)",
      err?.message ?? err
    );
    delistZeroEligibleKeys = null;
  }
  const tryPushDelistZero = (
    providerKey: string,
    supplierKey: string | null,
    supplierVariantId: string | null,
    manualNote: string | null
  ) => {
    if (!shouldEmitGalaxusDelistZero(providerKey, delistZeroEligibleKeys)) {
      zeroSkippedNotEligible += 1;
      return;
    }
    rows.push(buildForceZeroStockRow(providerKey, supplierKey, supplierVariantId, manualNote));
  };
  for (const supersededKey of supersededProviderKeys) {
    if (!pushZeroRowsEarly || !supersededKey) continue;
    tryPushDelistZero(supersededKey, null, null, "listing-alias-superseded");
  }

  mark("listingAlias", tAlias);
  const tStx = Date.now();
  const stxGtins = Array.from(
    new Set(
      exportCandidates
        .filter((candidate: any) => String(candidate?.providerKey ?? "").startsWith("STX_"))
        .map((candidate: any) => String(candidate?.mapping?.gtin ?? "").trim())
        .filter((value: string) => value.length > 0)
    )
  );
  const stxEtaByGtin = new Map<string, { min: Date; max: Date }>();
  if (stxGtins.length > 0) {
    const chunkSize = 500;
    const batches: string[][] = [];
    for (let idx = 0; idx < stxGtins.length; idx += chunkSize) {
      batches.push(stxGtins.slice(idx, idx + chunkSize));
    }
    let supportsCancelledAt = true;
    const rows: Array<{ gtin: string; etaMin: Date; etaMax: Date }> = [];
    // Catalog scale: ~hundreds of IN(500) lookups for a table where only ~1.6k rows carry an ETA
    // (4+ min `stxEta` phase). Read the ETA rows once and keep the exact gtins we asked for.
    const bulkEta = stxGtins.length > STX_ETA_BULK_THRESHOLD;
    if (bulkEta) {
      const wanted = new Set(stxGtins);
      const etaWhere = {
        stockxOrderId: { not: null },
        etaMin: { not: null },
        etaMax: { not: null },
      };
      let etaRows: Array<{ gtin: string; etaMin: Date; etaMax: Date }>;
      try {
        etaRows = await (prismaAny as any).stxPurchaseUnit.findMany({
          where: { ...etaWhere, cancelledAt: null },
          select: { gtin: true, etaMin: true, etaMax: true },
        });
      } catch (error: any) {
        if (!String(error?.message ?? "").includes("Unknown argument `cancelledAt`")) throw error;
        etaRows = await (prismaAny as any).stxPurchaseUnit
          .findMany({ where: etaWhere, select: { gtin: true, etaMin: true, etaMax: true } })
          .catch(() => []);
      }
      for (const row of etaRows) {
        if (wanted.has(row.gtin)) rows.push(row);
      }
      batches.length = 0;
    }
    for (const batch of batches) {
      try {
        const batchRows = await (prismaAny as any).stxPurchaseUnit.findMany({
          where: supportsCancelledAt
            ? {
                gtin: { in: batch },
                cancelledAt: null,
                stockxOrderId: { not: null },
                etaMin: { not: null },
                etaMax: { not: null },
              }
            : {
                gtin: { in: batch },
                stockxOrderId: { not: null },
                etaMin: { not: null },
                etaMax: { not: null },
              },
          select: { gtin: true, etaMin: true, etaMax: true },
        });
        rows.push(...batchRows);
      } catch (error: any) {
        const message = String(error?.message ?? "");
        if (supportsCancelledAt && message.includes("Unknown argument `cancelledAt`")) {
          supportsCancelledAt = false;
          const batchRows = await (prismaAny as any).stxPurchaseUnit
            .findMany({
              where: {
                gtin: { in: batch },
                stockxOrderId: { not: null },
                etaMin: { not: null },
                etaMax: { not: null },
              },
              select: { gtin: true, etaMin: true, etaMax: true },
            })
            .catch(() => []);
          rows.push(...batchRows);
          continue;
        }
        throw error;
      }
    }
    for (const row of rows) {
      const gtin = String(row?.gtin ?? "").trim();
      if (!gtin || !row?.etaMin || !row?.etaMax) continue;
      const min = new Date(row.etaMin);
      const max = new Date(row.etaMax);
      if (!stxEtaByGtin.has(gtin)) {
        stxEtaByGtin.set(gtin, { min, max });
        continue;
      }
      const current = stxEtaByGtin.get(gtin)!;
      if (min.getTime() < current.min.getTime()) current.min = min;
      if (max.getTime() > current.max.getTime()) current.max = max;
    }
  }

  mark("stxEta", tStx);
  const tAvailStock = Date.now();
  const stockBySupplierVariantId = await attachAvailableStock(
    exportCandidates
      .map((candidate: any) => candidate?.variant)
      .filter((variant: any) => Boolean(variant))
  );
  mark("availableStock", tAvailStock);
  const tEvidence = Date.now();
  const evidenceBySupplierVariantId = await loadGalaxusStockEvidence(
    exportCandidates.map((candidate: any) => String(candidate?.variant?.supplierVariantId ?? ""))
  );
  mark("evidence", tEvidence);
  const tRows = Date.now();
  let evidenceStockRows = 0;
  let evidenceStockPositive = 0;

  // Physical mirror: merge into dropship qty only when RESOLVER_MERGE_PHYSICAL is on.
  // Bussigny 48h route always reads the same map so 1030 on-hand is not flag-gated.
  const mergePhysical = isPhysicalMergeEnabled();
  let physicalByGtin: PhysicalStockMap = new Map();
  const gtins = exportCandidates
    .map((c: any) => String(c?.mapping?.gtin ?? "").trim())
    .filter((g: string) => g.length > 0);
  if (gtins.length > 0) {
    // Same as loadPhysicalMirrorStockByGtin unless WAREHOUSE_GALAXUS_MIRROR is « live »: then the pairs
    // counted in the warehouse module are the on-hand quantity of their barcode.
    physicalByGtin = await loadGalaxusPhysicalStockByGtin(gtins);
  }

  const pushZeroRows = isGalaxusStockZeroPushEnabled();
  const stxSizeMedianIndex = buildStxSizePriceMedianIndex(exportCandidates);
  const contestedCores = new Set(Array.from(gtinLosers.values(), (l) => l.core));
  const liveWinnerByCore = new Map<string, string>();
  exportCandidates.forEach((candidate) => {
    const variant = candidate.variant as any;
    const providerKey = candidate.providerKey ?? "";
    if (!providerKey) return;
    const mappingSupplierKey = (candidate as any)?.mapping?.supplierKey ?? null;
    const supplierVariantIdEarly = String(variant?.supplierVariantId ?? "");
    // Delisted rows (XNT / dead + BAE kill / stock-positive allowlist): omitted by default;
    // with GALAXUS_STOCK_ZERO_PUSH=1 they bypass catalog-ready / MOQ and get QuantityOnStock=0.
    if (
      isXntFeedBlockedBrand(variant) ||
      shouldForceDeadStockZero({
        supplierKey: mappingSupplierKey,
        supplierVariantId: supplierVariantIdEarly,
        providerKey,
      }) ||
      shouldForceBaeStockZero({
        supplierKey: mappingSupplierKey,
        supplierVariantId: supplierVariantIdEarly,
        providerKey,
        manualLock: variant?.manualLock,
        manualPrice: variant?.manualPrice != null ? Number(variant.manualPrice) : null,
        manualStock: variant?.manualStock != null ? Number(variant.manualStock) : null,
        stock: variant?.stock != null ? Number(variant.stock) : null,
      }) ||
      shouldForceGalaxusStockZero({
        supplierKey: mappingSupplierKey,
        supplierVariantId: supplierVariantIdEarly,
        providerKey,
      })
    ) {
      if (pushZeroRows) {
        tryPushDelistZero(
          providerKey,
          mappingSupplierKey,
          supplierVariantIdEarly,
          variant?.manualNote ?? null
        );
      }
      return;
    }
    const rawAssortmentBlock = galaxusAssortmentBlockReasonForCandidate(candidate, stxSizeMedianIndex);
    const assortmentBlock = assortmentBlockWithWarehouse(
      rawAssortmentBlock,
      physicalByGtin.get(String(candidate?.mapping?.gtin ?? "").trim()),
      warehousePairLiftsAssortmentBlock
    );
    // Our pair lifted a block on the row's own offer (supplier switched off…): only our pair may be published.
    const ownOfferBlocked = ownOfferBlockedForWarehouse(rawAssortmentBlock, assortmentBlock);
    // Blocked rows stay in master/specs but are omitted from stock + offer.
    if (assortmentBlock) {
      assortmentStats[assortmentBlock] += 1;
      if (pushZeroRows) {
        tryPushDelistZero(
          providerKey,
          mappingSupplierKey,
          supplierVariantIdEarly,
          variant?.manualNote ?? null
        );
      }
      return;
    }
    const sellPrice = Number(candidate.sellPriceExVat);
    if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
      if (providerKey) skippedProviderKeys.push(providerKey);
      return;
    }
    const supplierVariantId = String(variant?.supplierVariantId ?? "");
    let availableStock = supplierVariantId
      ? stockBySupplierVariantId.get(supplierVariantId)
      : undefined;
    if (usesGalaxusEvidenceStock(supplierVariantId)) {
      availableStock = resolveGalaxusEvidenceStock(evidenceBySupplierVariantId.get(supplierVariantId));
      evidenceStockRows += 1;
      if (availableStock > 0) evidenceStockPositive += 1;
    }
    const manualLock = Boolean(variant?.manualLock);
    const manualStockRaw = variant?.manualStock;
    const manualStock =
      manualStockRaw === null || manualStockRaw === undefined ? null : Number.parseInt(String(manualStockRaw), 10);
    const baseStock = Number.parseInt(String(variant?.stock ?? 0), 10);
    // Operator liquidation qty is final — do not let inventory events / STX ask caps override it.
    // A locked StockX row without manualStock publishes 0: never StockX asks at the manual price.
    const lockedManualStock = resolveManualLockStock({
      manualLock,
      manualStock,
      supplierVariantId,
      providerKey,
    });
    const rawStock =
      lockedManualStock !== null
        ? lockedManualStock
        : availableStock !== undefined
          ? availableStock
          : baseStock;
    const isStx = supplierVariantId.startsWith("stx_") || providerKey.startsWith("STX_");
    const deliveryType = String(variant?.deliveryType ?? "");
    const kickdbProduct = (candidate as any)?.product ?? (candidate as any)?.kickdbVariant?.product ?? null;
    const gtinKey = String(candidate?.mapping?.gtin ?? "").trim();
    const isStxPublishableByDelivery = !isStx || isStxMarketplacePublishableDeliveryType(deliveryType, {
      slug: kickdbProduct?.urlKey ?? null,
      product: kickdbProduct,
      productName: variant?.supplierProductName ?? kickdbProduct?.name ?? null,
    });
    const dropshipStock =
      lockedManualStock !== null
        ? lockedManualStock
        : isStx && isStxPublishableByDelivery
          ? publishStxStockFromAsks(rawStock)
          : isStx
            ? 0
            : rawStock;

    // What this row publishes for a given physical row: quantity, and the warehouse fields that go with it.
    const publishFor = (phys: PhysicalStockRow | undefined) => {
      const hasPhysicalStock = Boolean(mergePhysical && phys && phys.qty > 0);
      // Keep physical pairs live even when STX delivery lane is not publishable.
      const isPublishableStx = isStxPublishableByDelivery || hasPhysicalStock;
      const dropshipDelisted = isStx && !isPublishableStx;
      let stock = dropshipStock;
      if (mergePhysical) {
        if (phys && phys.qty > 0) {
          const merged = mergePhysicalWithDropship({
            dropshipStock,
            physicalQty: phys.qty,
            dropshipDelisted,
            // Shelf/soldes price — physical qty only, never stack STX asks.
            liquidationLocked:
              manualLock || (Boolean(variant?.manualPrice) && Number(variant.manualPrice) > 0),
          });
          stock = merged.finalStock;
        }
      }

      // Same quantity the price file works from (before the 48h route below): « is the elected offer in stock ».
      const stockBeforeRoute = stock;
      // Bussigny (1030) on-hand is the 48h route. One ProviderKey cannot promise
      // 48h and dropship at once, so that row publishes Bussigny qty only.
      const warehouseFields = galaxusStockWarehouseFields(
        Number(phys?.bussignyQty ?? 0),
        gtinKey,
        { scannedInWarehouse: phys?.route48h === true }
      );
      if (warehouseFields.ship48h && warehouseFields.quantity != null) {
        stock = warehouseFields.quantity;
      }
      return { stock, stockBeforeRoute, hasPhysicalStock, warehouseFields };
    };
    // Our pair or the elected offer, decided on the same inputs as the price file (same price function, same
    // stock rules): the elected offer keeps the row (stock, route, no 48h flag) when it is in stock and cheaper
    // than our pair; otherwise the warehouse quantity and 2-day route apply.
    const physical = physicalAfterElection(gtinKey ? physicalByGtin.get(gtinKey) : undefined, {
      priceChf: () => resolveGalaxusRowPriceExVat(candidate),
      inStock: (shopRow) => !ownOfferBlocked && publishFor(shopRow).stockBeforeRoute > 0,
    });
    const published = publishFor(physical);
    let stock = published.stock;
    const hasPhysicalStock = published.hasPhysicalStock;
    const warehouseFields = published.warehouseFields;
    const shelf = resolveExpressShelfFeed({
      providerKey,
      gtin: gtinKey || variant?.gtin,
      manualStock,
      standardBuyPrice: variant?.standardBuyPrice,
      standardSuggestedRetailInclVat: variant?.standardSuggestedRetailPriceInclVat,
      standardAsks: readExpressShelfStandardAsks(variant?.manualNote),
      deliveryType,
      variantStock: baseStock,
    });
    // Express shelf: qty + DD while the allocation lasts. Sold out: normal delivery, no 48h.
    const directDeliveryOverride: "0" | "1" | null =
      shelf && !warehouseFields.ship48h ? (shelf.mode === "express" ? "1" : "0") : null;
    if (shelf && !warehouseFields.ship48h) {
      stock = expressShelfPublishedStock(shelf, { deliveryType, computedStock: stock });
    }

    if (!Number.isFinite(stock) || stock < 0) {
      return;
    }

    // Never stock-publish incomplete catalog rows (no image/name/brand).
    // Stock-only ProviderKeys → Galaxus "Add" + "GTIN is missing" (NER shell products).
    if (!isGalaxusCatalogReady(variant)) {
      if (pushZeroRows) {
        tryPushDelistZero(
          providerKey,
          mappingSupplierKey,
          supplierVariantIdEarly,
          variant?.manualNote ?? null
        );
      }
      return;
    }

    const moq = warehouseFields.ship48h
      ? { minimumOrderQuantity: 1, orderQuantitySteps: 1 }
      : resolveGalaxusStockMoq({
          supplierKey: (candidate as any)?.mapping?.supplierKey ?? null,
          supplierVariantId,
          providerKey,
          manualNote: variant?.manualNote ?? null,
        });
    // Omitting a 0 leaves yesterday's price live on Galaxus. Send the zero.
    if (stock <= 0) {
      if (pushZeroRows) {
        tryPushDelistZero(
          providerKey,
          mappingSupplierKey,
          supplierVariantId,
          variant?.manualNote ?? null
        );
      }
      return;
    }
    // GLD (and any MOQ>1 supplier): do not list variants that cannot fill a min order.
    if (!meetsGalaxusStockMoq(stock, moq)) {
      return;
    }

    let restockDate = "";
    let restockTime = "";
    const gtin = String(candidate?.mapping?.gtin ?? "").trim();
    // 48h route is in-stock only. RestockTime is a backorder signal when qty hits 0.
    if (warehouseFields.ship48h) {
      restockDate = "";
      restockTime = "";
    } else if (isStx && gtin && stxEtaByGtin.has(gtin)) {
      const range = stxEtaByGtin.get(gtin)!;
      const minPlusOne = addDays(range.min, 1);
      const maxPlusOne = addDays(range.max, 1);
      restockDate = toIsoDate(maxPlusOne);
      restockTime = businessDaysBetween(new Date(), minPlusOne).toString();
    } else {
      // Fallback: per-variant lead time (calendar days) when no STX order ETA row exists.
      const leadRaw = variant?.leadTimeDays;
      const leadParsed =
        leadRaw === null || leadRaw === undefined ? NaN : Number.parseInt(String(leadRaw), 10);
      if (Number.isFinite(leadParsed) && leadParsed >= 0) {
        restockTime = String(leadParsed);
        restockDate = toIsoDate(addDays(new Date(), leadParsed));
      }
    }

    const moqFields = formatGalaxusStockMoqFields(moq);

    const isGld = isGalaxusGldSupplierLine({
      supplierVariantId,
      providerKey,
      supplierPid: providerKey,
    });

    const electionCore = gtinCore(candidate?.gtin);
    if (electionCore && contestedCores.has(electionCore)) {
      liveWinnerByCore.set(electionCore, providerKey);
    }

    rows.push({
      ProviderKey: providerKey,
      QuantityOnStock: Number.isFinite(stock) ? stock.toString() : "0",
      RestockTime: restockTime,
      RestockDate: restockDate,
      ...moqFields,
      TradeUnit: "",
      LogisticUnit: "",
      WarehouseCountry: warehouseFields.warehouseCountry,
      WarehouseId: warehouseFields.warehouseId,
      // GLD: no DD. STX standard dropship: no DD. Bussigny 48h ships direct.
      DirectDeliverySupported:
        directDeliveryOverride ??
        (warehouseFields.ship48h
          ? "1"
          : resolveGalaxusDirectDeliverySupported({
              isGld,
              isStx,
              deliveryType,
              hasPhysicalStock,
            })),
      DeliveryRouteId: warehouseFields.deliveryRouteId,
    });
  });
    let finalRows = rows;
    const allowAlternatives = !supplier || supplier.toLowerCase() === "ner";
    if (allowAlternatives) {
      const normalByGtin = new Map<string, number>();
      const normalByProviderKey = new Map<string, number>();
      for (const candidate of exportCandidates) {
        const gtin = String(candidate?.gtin ?? "").trim();
        const providerKey = String(candidate?.providerKey ?? "").trim();
        const price = Number(candidate?.sellPriceExVat);
        if (gtin && Number.isFinite(price)) normalByGtin.set(gtin, price);
        if (providerKey && Number.isFinite(price)) normalByProviderKey.set(providerKey, price);
      }
      const alternatives = await loadAlternativeProductsForExport({
        providerKeys: providerKeys.length > 0 ? providerKeys : undefined,
      });
      const { exportable, excluded } = filterAlternativeProducts({
        alternatives,
        normalByGtin,
        normalByProviderKey,
        galaxusAssortmentPolicy: true,
      });
      const altRows = buildGalaxusAlternativeStockRows(exportable);
      for (const item of excluded) {
        if (item.reason !== "ASSORTMENT_POLICY") continue;
        assortmentStats.alternative += 1;
        if (!pushZeroRows) continue;
        const altKey = String(item.product.providerKey ?? "").trim();
        if (!shouldEmitGalaxusDelistZero(altKey, delistZeroEligibleKeys)) {
          zeroSkippedNotEligible += 1;
          continue;
        }
        altRows.push(buildForceZeroStockRow(altKey, null, null));
      }
      finalRows = [...rows, ...altRows];
      if (finalRows.length < rows.length) {
        return NextResponse.json(
          { ok: false, error: "Alternative merge would shrink export rows." },
          { status: 409 }
        );
      }
    }

    // Election losers that Galaxus still shows live: send one zero (under every live key of the
    // losing variant, listing aliases included) so only the winner stays sellable. Only when the
    // winner is live in this file AND has master data — otherwise zeroing could take the product
    // dark (omitting the loser is the old behavior).
    let electionLoserZeros = 0;
    if (pushZeroRows && liveWinnerByCore.size > 0) {
      const tLosers = Date.now();
      try {
        const emittedKeys = new Set(finalRows.map((row) => String(row.ProviderKey ?? "").trim()));
        const masterKnownWinners = await loadMasterSnapshotKeySet(liveWinnerByCore.values());
        const retiring = Array.from(gtinLosers.entries()).filter(([loserKey, loser]) => {
          const winnerKey = liveWinnerByCore.get(loser.core);
          return Boolean(winnerKey && winnerKey !== loserKey && masterKnownWinners.has(winnerKey));
        });
        const liveKeysBySv = await loadLiveGalaxusKeysBySupplierVariant(
          retiring.map(([, loser]) => loser.supplierVariantId ?? "")
        );
        const loserRows: ExportRow[] = [];
        const zeroed = new Set<string>();
        for (const [loserKey, loser] of retiring) {
          const winnerKey = liveWinnerByCore.get(loser.core);
          const keys = [loserKey, ...(liveKeysBySv.get(loser.supplierVariantId ?? "") ?? [])];
          for (const key of keys) {
            if (zeroed.has(key) || emittedKeys.has(key) || key === winnerKey) continue;
            if (gtinCoreOfProviderKey(key) !== loser.core) continue;
            zeroed.add(key);
            if (!shouldEmitGalaxusDelistZero(key, delistZeroEligibleKeys)) {
              zeroSkippedNotEligible += 1;
              continue;
            }
            loserRows.push(
              buildForceZeroStockRow(key, null, loser.supplierVariantId, loser.manualNote)
            );
          }
        }
        electionLoserZeros = loserRows.length;
        if (loserRows.length > 0) finalRows = [...finalRows, ...loserRows];
      } catch (err: any) {
        console.warn(
          "[GALAXUS][EXPORT][STOCK] GTIN loser zeros skipped (master lookup failed)",
          err?.message ?? err
        );
      }
      mark("gtinLoserZeros", tLosers);
    }

    // Hard invariant: one row per ProviderKey. Candidates are unique, but the
    // listing-alias superseded zeros, delist zeros and alternative-product merges can
    // re-emit a key that already has a row. Duplicate keys poison the snapshot rebuild
    // (createMany skipDuplicates persists fewer rows than parsed → assert fails →
    // snapshot stays invalid → every push runs the expensive live path, 2026-11-01
    // outage) and are undefined behavior on the Galaxus side. First occurrence wins —
    // same row the snapshot persister kept.
    const seenFinalKeys = new Set<string>();
    const duplicateKeySamples: string[] = [];
    let duplicateRowsDropped = 0;
    const dedupedRows = finalRows.filter((row) => {
      const key = String(row.ProviderKey ?? "").trim();
      if (!key) return false;
      if (seenFinalKeys.has(key)) {
        duplicateRowsDropped += 1;
        if (duplicateKeySamples.length < 20) duplicateKeySamples.push(key);
        return false;
      }
      seenFinalKeys.add(key);
      return true;
    });
    if (duplicateRowsDropped > 0) {
      console.warn("[GALAXUS][EXPORT][STOCK] dropped duplicate ProviderKey rows", {
        dropped: duplicateRowsDropped,
        kept: dedupedRows.length,
        sampleKeys: duplicateKeySamples,
      });
    }
    finalRows = dedupedRows;

    // Offers last published as buyable that this build dropped (price cap, assortment
    // gate, sold out): omitting them leaves the old cheap price on sale at Galaxus.
    if (pushZeroRows && !supplier && (all || providerKeys.length > 0)) {
      try {
        const unsafe = await findUnsafeStxOfferKeys(providerKeys.length > 0 ? providerKeys : null);
        const zeros = unsafe
          .filter((key) => !seenFinalKeys.has(key))
          .map((key) => buildForceZeroStockRow(key, "stx", null, null));
        if (zeros.length > 0) {
          finalRows = finalRows.concat(zeros);
          console.warn("[GALAXUS][EXPORT][STOCK] zeroed unsafe STX offers", {
            count: zeros.length,
            sampleKeys: zeros.slice(0, 10).map((row) => row.ProviderKey),
          });
        }
      } catch (err: any) {
        console.error("[GALAXUS][EXPORT][STOCK] unsafe offer check failed", err?.message ?? err);
      }
    }

    // Last word, whatever offer won: a product taken off Galaxus by hand goes out at 0.
    const blockedKeys = await loadGalaxusBlockedKeys();
    if (blockedKeys.size > 0) {
      const gtinByKey = new Map<string, string>();
      for (const c of exportCandidates) {
        if (c.providerKey) gtinByKey.set(c.providerKey, String((c as any)?.mapping?.gtin ?? (c as any)?.gtin ?? "").trim());
      }
      const res = zeroBlockedRows({
        rows: finalRows,
        blocked: blockedKeys,
        gtinOfKey: (key) => gtinByKey.get(key),
        zero: (key) => buildForceZeroStockRow(key, null, null),
      });
      finalRows = res.rows;
      if (res.zeroed.length > 0) console.info("[GALAXUS][EXPORT][STOCK] taken off by hand", { count: res.zeroed.length, sampleKeys: res.zeroed.slice(0, 10) });
    }

    mark("rowsAndAlternatives", tRows);
    timing.total = Date.now() - tStart;
    console.info("[GALAXUS][EXPORT][STOCK][TIMING] phase ms", {
      ...timing,
      candidates: exportCandidates.length,
      rows: finalRows.length,
      duplicateRowsDropped,
      gtinLosers: gtinLosers.size,
      electionLoserZeros,
    });
    const csv = toCsv(headers, finalRows);
    const filename = `galaxus-stock-${supplier ?? "all"}-${Date.now()}.csv`;
    const trmExcluded = totalTrmFeedExclusions(trmExclusionStats);
    if (trmExcluded > 0) {
      console.info("[GALAXUS][EXPORT][STOCK][TRM] Excluded rows", trmExclusionStats);
    }
    console.info("[GALAXUS][EXPORT][STOCK][ASSORTMENT] Delisted rows", assortmentStats);
    if (zeroSkippedNotEligible > 0) {
      console.info("[GALAXUS][EXPORT][STOCK] Skipped delist zeros (already zeroed / never live)", {
        count: zeroSkippedNotEligible,
        eligibleKeys: delistZeroEligibleKeys?.size ?? null,
      });
    }
    if (evidenceStockRows > 0) {
      console.info("[GALAXUS][EXPORT][STOCK][EVIDENCE] Stock from scraper evidence", {
        rows: evidenceStockRows,
        positive: evidenceStockPositive,
      });
    }
    if (skippedProviderKeys.length > 0) {
      console.info("[GALAXUS][EXPORT][STOCK] Skipped invalid price", {
        count: skippedProviderKeys.length,
        providerKeys: Array.from(new Set(skippedProviderKeys)),
      });
    }

    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Total-Rows": finalRows.length.toString(),
        "X-Offset": offset.toString(),
        "X-TRM-Excluded": trmFeedExclusionsHeaderValue(trmExclusionStats),
        "X-Assortment-Delisted": `${galaxusAssortmentStatsHeaderValue(assortmentStats)};alternative=${assortmentStats.alternative}`,
      },
    });
  } catch (error: any) {
    console.error("Stock export failed", error);
    return NextResponse.json(
      { ok: false, error: error?.message ?? "Stock export failed" },
      { status: 500 }
    );
  }
}
