import { NextResponse } from "next/server";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { prisma } from "@/app/lib/prisma";
import { GALAXUS_PRICE_CURRENCY, GALAXUS_PRICE_MODEL } from "@/galaxus/edi/config";
import { toCsv } from "@/galaxus/exports/csv";
import { calcGalaxusStxSellFromSourceCost, getDefaultPricing } from "@/galaxus/exports/pricing";
import { PARTNER_KEY_SELECT, partnerKeysLowerSet } from "@/galaxus/exports/partnerPricing";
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
  buildGalaxusAlternativeOfferRows,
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
import { attachAvailableStock } from "@/inventory/availableStock";
import { classifyProductPricingKind, computeChannelVariantPrice } from "@/inventory/pricingPolicy";
import {
  calcSuggestedRetailFromStoredStxBuyPrice,
} from "@/galaxus/pricing/suggestedSellPrice";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import { isStxMarketplacePublishableDeliveryType } from "@/galaxus/stx/variantPriceLanes";
import {
  isGalaxusCatalogReady,
  isGalaxusSellableStock,
  isXntFeedBlockedBrand,
} from "@/galaxus/exports/feedEligibility";
import {
  isBaeManualWarehouseFeedAllowed,
  isDeadFeedBlocked,
} from "@/galaxus/exports/deadSupplierKill";
import {
  buildStxSizePriceMedianIndex,
  createGalaxusAssortmentStats,
  galaxusAssortmentBlockReasonForCandidate,
  galaxusAssortmentStatsHeaderValue,
} from "@/galaxus/exports/assortmentPolicy";
import {
  attachHasImageSignalToMappings,
  FEED_VARIANT_SELECT_GATE_NO_IMAGES,
} from "@/galaxus/exports/variantImagePresence";
import {
  galaxusDeliveryRouteIdForBussignyQty,
  GALAXUS_OFFER_ROUTE_HEADER,
} from "@/galaxus/warehouse/delivery48h";
import {
  isPhysicalMergeEnabled,
  loadPhysicalMirrorStockByGtin,
  mergePhysicalWithDropship,
  type PhysicalStockMap,
} from "@/shopify/inventory/physicalAvailability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ExportRow = Record<string, string>;

function decimalToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return value.toString();
  return String(value);
}


function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object" && "toString" in value) {
    const parsed = Number.parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export async function GET(request: Request) {
  const prismaAny = prisma as any;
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
  const trmExclusionStats = createTrmFeedExclusionStats();
  const assortmentStats = createGalaxusAssortmentStats();

  const rows: ExportRow[] = [];
  const skippedProviderKeys: string[] = [];
  let skippedInvalidPrice = 0;
  let skippedMissingProviderKey = 0;
  let bestByGtin = new Map<string, any>();
  const pageSize = all ? 5000 : limit;
  let currentOffset = all ? 0 : offset;
  let lastBatch = 0;
  let cursorId: string | null = null;

  const currency = GALAXUS_PRICE_CURRENCY.toUpperCase();
  const isMerchant = GALAXUS_PRICE_MODEL.toLowerCase() === "merchant";
  const defaults = getDefaultPricing();
  const vatRateDefault = defaults.vatRate;
  const priceHeader = isMerchant
    ? `SalesPriceExclVat_${currency}`
    : `PurchasePriceExclVat_${currency}`;
  const headers = isMerchant
    ? ["ProviderKey", priceHeader, "VatRatePercentage", GALAXUS_OFFER_ROUTE_HEADER]
    : [
        "ProviderKey",
        priceHeader,
        "SuggestedRetailPriceInclVat_CHF",
        "VatRatePercentage",
        GALAXUS_OFFER_ROUTE_HEADER,
      ];

  const partners = await prismaAny.partner.findMany({ select: PARTNER_KEY_SELECT });
  const galaxusPartnerKeysLower = partnerKeysLowerSet(partners);

  const kickdbVariantSelect = {
    sizeEu: true,
    sizeUs: true,
    product: {
      select: {
        urlKey: true,
        name: true,
        brand: true,
        retailPrice: true,
      },
    },
  };
  const electionOptions: Parameters<typeof accumulateBestCandidates>[2] = {
    keyBy: "gtin",
    normalizeGtinKey: true,
    requireProductName: false,
    // Same gate as stock/master: no-image winners get dropped later → empty GTIN.
    requireImage: true,
    preferInStock: true,
    galaxusPartnerKeysLower,
    onExclude: (payload) => {
      if (payload.supplierKey === "trm") {
        recordTrmFeedExclusion(trmExclusionStats, payload.reason);
      }
    },
  };

  if (all && !supplier && providerKeys.length === 0 && isFeedHeapScanEnabled()) {
    // Full catalog: read every table once in physical order (see feedHeapScan.ts) instead of
    // ~530 random-IO pages; the election restores the id-desc winners and row order.
    const election = createOrderIndependentGtinElection(electionOptions);
    const scan = await scanFeedMappingsInHeapOrder({
      mappingsWhereSql: buildFeedMappingsWhereSql(supplier, all),
      kickdbVariantSelect,
      logTag: "[GALAXUS][EXPORT][OFFER]",
      onPage: async (mappings) => {
        await attachHasImageSignalToMappings(mappings);
        election.add(mappings);
      },
    });
    bestByGtin = election.finish();
    console.info("[GALAXUS][EXPORT][OFFER] heap scan done", { ...scan, gtins: bestByGtin.size });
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
  // Remapped GTINs: price the ProviderKey Galaxus already ingested (no re-ingest).
  const listingIdentities = await loadGalaxusListingIdentities(
    filteredCandidates.map((c: any) => ({
      supplierVariantId: c?.variant?.supplierVariantId ?? c?.mapping?.supplierVariantId,
      providerKey: c?.providerKey,
    }))
  );
  const { candidates: exportCandidates } = applyListingAliasToCandidates(
    filteredCandidates,
    listingIdentities
  );
  const stockBySupplierVariantId = await attachAvailableStock(
    exportCandidates
      .map((candidate: any) => candidate?.variant)
      .filter((variant: any) => Boolean(variant))
  );

  // Phase 2 — physical mirror merge (flag-gated). Keeps parity with the stock
  // feed so offer rows aren't skipped by the qty>0 gate when only physical
  // stock exists.
  const mergePhysical = isPhysicalMergeEnabled();
  // Mirror is always loaded: Bussigny qty picks the delivery route per row (same
  // source as the stock file). Merging it into stock stays behind the flag.
  const gtins = exportCandidates
    .map((c: any) => String(c?.mapping?.gtin ?? "").trim())
    .filter((g: string) => g.length > 0);
  const physicalByGtin: PhysicalStockMap = await loadPhysicalMirrorStockByGtin(gtins);

  const stxSizeMedianIndex = buildStxSizePriceMedianIndex(exportCandidates);

  for (const candidate of exportCandidates) {
    const mapping = candidate.mapping;
    const variant = candidate.variant as any;
    const product = candidate.product as any;
    const providerKey = candidate.providerKey ?? "";
    // XNT Pollin / Berrybase: no offer/price updates (block cascades from
    // master feed skip). Stock feed emits 0 to actively delist prior pushes.
    if (isXntFeedBlockedBrand(variant)) continue;
    const manualLock = Boolean(variant?.manualLock);
    const manualPrice = parseNumber(variant?.manualPrice);
    const manualStockRaw = variant?.manualStock;
    const manualStock =
      manualStockRaw === null || manualStockRaw === undefined ? null : Number.parseInt(String(manualStockRaw), 10);
    const deadBlocked = isDeadFeedBlocked({
      supplierKey: (candidate as any)?.mapping?.supplierKey ?? null,
      supplierVariantId: variant?.supplierVariantId,
      providerKey,
    });
    const baeWarehouseOk = isBaeManualWarehouseFeedAllowed({
      supplierKey: (candidate as any)?.mapping?.supplierKey ?? null,
      supplierVariantId: variant?.supplierVariantId,
      providerKey,
      manualLock,
      manualPrice,
      manualStock,
      stock: variant?.stock,
    });
    if (deadBlocked && !baeWarehouseOk) {
      continue;
    }
    const assortmentBlock = galaxusAssortmentBlockReasonForCandidate(candidate, stxSizeMedianIndex);
    if (assortmentBlock) {
      assortmentStats[assortmentBlock] += 1;
      continue;
    }
    const sellPrice = Number(candidate.sellPriceExVat);
    const vatRate = vatRateDefault;
    // manualPrice is the final Galaxus PurchasePriceExclVat — never strip VAT / never re-margin.
    const lockedFinalExVat =
      manualLock && manualPrice && manualPrice > 0 ? manualPrice : null;
    const channelClassification = classifyProductPricingKind({
      title: candidate?.product?.name ?? variant?.supplierProductName ?? null,
      sizeRaw: variant?.sizeRaw ?? null,
      sizeNormalized: variant?.sizeNormalized ?? null,
      sizeEu: candidate?.kickdbVariant?.sizeEu ?? null,
      sizeUs: candidate?.kickdbVariant?.sizeUs ?? null,
    });
    // Galaxus feed price must use margin-adjusted sell (from gtinSelection), not raw DB buy.
    // Locked manual price is already final — skip channel multipliers.
    const baseForChannel = lockedFinalExVat && lockedFinalExVat > 0 ? lockedFinalExVat : sellPrice;
    const channelAdjustedPrice = lockedFinalExVat
      ? lockedFinalExVat
      : computeChannelVariantPrice({
          channel: "GALAXUS",
          basePrice: baseForChannel,
          classification: channelClassification,
        });
    let priceValue =
      channelAdjustedPrice && channelAdjustedPrice > 0
        ? channelAdjustedPrice
        : baseForChannel && baseForChannel > 0
          ? baseForChannel
          : sellPrice;
    const supplierVariantId = String(variant?.supplierVariantId ?? "");
    const isStx = supplierVariantId.startsWith("stx_") || providerKey.startsWith("STX_");
    // Hard floor: never publish STX PurchasePrice below source buy (stale snapshot / bad lock).
    // Locked manualPrice is the invoice. StockX ask must not raise it (hoodie 69 vs ask 225).
    if (isStx && !lockedFinalExVat && Number.isFinite(priceValue) && priceValue > 0) {
      const buy = parseNumber(variant?.price);
      if (buy != null && buy > 0 && priceValue < buy) {
        const floor = calcGalaxusStxSellFromSourceCost(buy);
        priceValue = floor != null && floor >= buy ? floor : buy;
      }
    }
    if (!Number.isFinite(priceValue) || priceValue <= 0) {
      skippedInvalidPrice += 1;
      if (providerKey) skippedProviderKeys.push(providerKey);
      continue;
    }
    const price = Number.isFinite(priceValue) && priceValue > 0 ? priceValue.toFixed(2) : "";
    const deliveryType = String(variant?.deliveryType ?? "");
    const kickdbProduct = product ?? candidate?.kickdbVariant?.product ?? null;
    const productHandle = String(kickdbProduct?.urlKey ?? "").trim();
    const productName = String(
      kickdbProduct?.name ?? variant?.supplierProductName ?? ""
    ).trim();

    let suggestedRetailPriceInclVat = "";
    if (isStx) {
      const storedSuggested = parseNumber(variant?.suggestedRetailPriceInclVat);
      const computed =
        storedSuggested !== null && storedSuggested > 0
          ? storedSuggested
          : calcSuggestedRetailFromStoredStxBuyPrice({
              storedBuyPriceChf: Number(variant?.price ?? 0),
              productHandle,
              productName,
              deliveryType,
            });
      if (computed !== null && computed > 0) {
        suggestedRetailPriceInclVat = String(computed);
      }
    }

    if (!providerKey || !price) {
      if (!providerKey) skippedMissingProviderKey += 1;
      continue;
    }

    const availableStock = supplierVariantId
      ? stockBySupplierVariantId.get(supplierVariantId)
      : undefined;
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
    const gtinKey = String(candidate?.mapping?.gtin ?? "").trim();
    const physical = gtinKey ? physicalByGtin.get(gtinKey) : undefined;
    const hasPhysicalStock = Boolean(mergePhysical && physical && physical.qty > 0);
    const isStxPublishableByDelivery = !isStx || isStxMarketplacePublishableDeliveryType(deliveryType, {
      slug: productHandle || null,
      product: kickdbProduct,
      productName,
    });
    // Physical stock must always stay sellable on Galaxus, even when STX lane
    // is non-express/standard and would be delisted for dropship.
    const isPublishableStx = isStxPublishableByDelivery || hasPhysicalStock;
    const dropshipDelisted = isStx && !isPublishableStx;
    const dropshipStock =
      lockedManualStock !== null
        ? lockedManualStock
        : isStx && isStxPublishableByDelivery
          ? publishStxStockFromAsks(rawStock)
          : isStx
            ? 0
            : rawStock;
    let effectiveStock = dropshipStock;
    if (mergePhysical) {
      if (physical && physical.qty > 0) {
        const merged = mergePhysicalWithDropship({
          dropshipStock,
          physicalQty: physical.qty,
          dropshipDelisted,
          // Manual price: physical units only, never stacked on top of StockX asks.
          liquidationLocked: manualLock,
        });
        effectiveStock = merged.finalStock;
      }
    }
    if (!Number.isFinite(effectiveStock) || effectiveStock <= 0) {
      continue;
    }
    // Incomplete catalog (esp. NER without image/name/brand) must not price-publish —
    // stock/offer-only keys make Galaxus attempt Add → "GTIN is missing".
    if (!isGalaxusCatalogReady(variant)) {
      continue;
    }
    if (
      !isGalaxusSellableStock(effectiveStock, {
        supplierKey: (candidate as any)?.mapping?.supplierKey ?? null,
        supplierVariantId,
        providerKey,
        manualNote: variant?.manualNote ?? null,
      })
    ) {
      continue;
    }

    const routeId = galaxusDeliveryRouteIdForBussignyQty(
      Number(physical?.bussignyQty ?? 0),
      gtinKey
    );
    if (isMerchant) {
      rows.push({
        ProviderKey: providerKey,
        [priceHeader]: price,
        VatRatePercentage: vatRate ? String(vatRate * 100) : "8.1",
        [GALAXUS_OFFER_ROUTE_HEADER]: routeId,
      });
      continue;
    }

    rows.push({
      ProviderKey: providerKey,
      [priceHeader]: price,
      SuggestedRetailPriceInclVat_CHF: suggestedRetailPriceInclVat,
      VatRatePercentage: vatRate ? String(vatRate * 100) : "8.1",
      [GALAXUS_OFFER_ROUTE_HEADER]: routeId,
    });
  }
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
    const { exportable } = filterAlternativeProducts({
      alternatives,
      normalByGtin,
      normalByProviderKey,
      galaxusAssortmentPolicy: true,
    });
    const altRows = buildGalaxusAlternativeOfferRows(exportable, { priceHeader, isMerchant });
    finalRows = [...rows, ...altRows];
    if (finalRows.length < rows.length) {
      return NextResponse.json(
        { ok: false, error: "Alternative merge would shrink export rows." },
        { status: 409 }
      );
    }
  }

  // Hard invariant: one row per ProviderKey (see stock route — duplicate keys break
  // the snapshot rebuild row-count assert and are undefined behavior at Galaxus).
  const seenFinalKeys = new Set<string>();
  const duplicateKeySamples: string[] = [];
  let duplicateRowsDropped = 0;
  finalRows = finalRows.filter((row) => {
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
    console.warn("[GALAXUS][EXPORT][OFFER] dropped duplicate ProviderKey rows", {
      dropped: duplicateRowsDropped,
      kept: finalRows.length,
      sampleKeys: duplicateKeySamples,
    });
  }

  const csv = toCsv(headers, finalRows);
  const filename = `galaxus-offer-${supplier ?? "all"}-${Date.now()}.csv`;
  const trmExcluded = totalTrmFeedExclusions(trmExclusionStats);
  if (trmExcluded > 0) {
    console.info("[GALAXUS][EXPORT][OFFER][TRM] Excluded rows", trmExclusionStats);
  }
  console.info("[GALAXUS][EXPORT][OFFER][ASSORTMENT] Blocked rows", assortmentStats);
  if (skippedProviderKeys.length > 0) {
    console.info("[GALAXUS][EXPORT][OFFER] Skipped invalid price", {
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
      "X-Assortment-Blocked": galaxusAssortmentStatsHeaderValue(assortmentStats),
      "X-Skipped-Invalid-Price": skippedInvalidPrice.toString(),
      "X-Skipped-Missing-ProviderKey": skippedMissingProviderKey.toString(),
    },
  });
}
