import { NextResponse } from "next/server";
import { loadPublishableWarehouseKeys } from "@/lib/warehouseCatalog/publishable";
import { loadWarehouseCarriedStxKeys } from "@/galaxus/exports/stxFeedGate";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { prisma } from "@/app/lib/prisma";
import { GALAXUS_PRICE_CURRENCY, GALAXUS_PRICE_MODEL } from "@/galaxus/edi/config";
import { toCsv } from "@/galaxus/exports/csv";
import { getDefaultPricing } from "@/galaxus/exports/pricing";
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
import {
  calcSuggestedRetailFromStoredStxBuyPrice,
  suggestedRetailNearOurPrice,
} from "@/galaxus/pricing/suggestedSellPrice";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import {
  expressShelfPublishedStock,
  readExpressShelfStandardAsks,
  resolveExpressShelfFeed,
} from "@/galaxus/stx/expressShelfLock";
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
  warehousePairLiftsAssortmentBlock,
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
  mergePhysicalWithDropship,
  type PhysicalStockMap,
  type PhysicalStockRow,
} from "@/shopify/inventory/physicalAvailability";
import { loadGalaxusPhysicalStockByGtin } from "@/lib/warehouseChannelStock/feedOverlay";
import { offerStockWithWarehouse, physicalAfterElection, warehouseOfferTerms, assortmentBlockWithWarehouse, ownOfferBlockedForWarehouse } from "@/lib/warehouseChannelStock/feedRules";
import { parseNumber, resolveGalaxusRowPriceExVat } from "@/galaxus/exports/offerRowPrice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ExportRow = Record<string, string>;

function decimalToString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return value.toString();
  return String(value);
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
  // With WAREHOUSE_GALAXUS_MIRROR « live », pairs counted in the warehouse module are that quantity (same call
  // as the stock file, so both files agree); otherwise this is loadPhysicalMirrorStockByGtin unchanged.
  const physicalByGtin: PhysicalStockMap = await loadGalaxusPhysicalStockByGtin(gtins);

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
    const rawAssortmentBlock = galaxusAssortmentBlockReasonForCandidate(candidate, stxSizeMedianIndex);
    const assortmentBlock = assortmentBlockWithWarehouse(
      rawAssortmentBlock,
      physicalByGtin.get(String(candidate?.mapping?.gtin ?? "").trim()),
      warehousePairLiftsAssortmentBlock
    );
    // Our pair lifted a block on the row's own offer (supplier switched off…): only our pair may be published.
    const ownOfferBlocked = ownOfferBlockedForWarehouse(rawAssortmentBlock, assortmentBlock);
    if (assortmentBlock) {
      assortmentStats[assortmentBlock] += 1;
      continue;
    }
    const vatRate = vatRateDefault;
    const gtinKey = String(candidate?.mapping?.gtin ?? "").trim();
    const supplierVariantId = String(variant?.supplierVariantId ?? "");
    const isStx = supplierVariantId.startsWith("stx_") || providerKey.startsWith("STX_");
    const deliveryType = String(variant?.deliveryType ?? "");
    const kickdbProduct = product ?? candidate?.kickdbVariant?.product ?? null;
    const productHandle = String(kickdbProduct?.urlKey ?? "").trim();
    const productName = String(
      kickdbProduct?.name ?? variant?.supplierProductName ?? ""
    ).trim();

    // The price this row publishes WITHOUT the warehouse (locked manual price, or margin-adjusted sell + STX floor).
    const electedPriceValue = resolveGalaxusRowPriceExVat(candidate);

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
    const isStxPublishableByDelivery = !isStx || isStxMarketplacePublishableDeliveryType(deliveryType, {
      slug: productHandle || null,
      product: kickdbProduct,
      productName,
    });
    const dropshipStock =
      lockedManualStock !== null
        ? lockedManualStock
        : isStx && isStxPublishableByDelivery
          ? publishStxStockFromAsks(rawStock)
          : isStx
            ? 0
            : rawStock;
    // Stock this row publishes for a given physical row (same rules as the stock file).
    const stockFor = (phys: PhysicalStockRow | undefined) => {
      const hasPhysicalStock = Boolean(mergePhysical && phys && phys.qty > 0);
      // Physical stock must always stay sellable on Galaxus, even when STX lane
      // is non-express/standard and would be delisted for dropship.
      const isPublishableStx = isStxPublishableByDelivery || hasPhysicalStock;
      const dropshipDelisted = isStx && !isPublishableStx;
      let stock = dropshipStock;
      if (mergePhysical && phys && phys.qty > 0) {
        stock = mergePhysicalWithDropship({
          dropshipStock,
          physicalQty: phys.qty,
          dropshipDelisted,
          // Manual price: physical units only, never stacked on top of StockX asks.
          liquidationLocked: manualLock,
        }).finalStock;
      }
      // The stock file publishes a warehouse pair on its own quantity whatever the dropship side says:
      // its price row must go out with it.
      return offerStockWithWarehouse(stock, phys);
    };
    // Set only by the warehouse mirror (« live »). Our pair or the elected offer, decided once per barcode on the
    // same inputs as the stock file: the elected offer keeps the row (price, stock, route) when it is in stock and
    // cheaper than our pair; otherwise the warehouse price, quantity and 2-day route apply.
    const physical = physicalAfterElection(gtinKey ? physicalByGtin.get(gtinKey) : undefined, {
      priceChf: () => electedPriceValue,
      inStock: (shopRow) => !ownOfferBlocked && stockFor(shopRow) > 0,
    });
    // Price a person validated for the pair (published as it is, like a shelf price).
    const warehousePrice = warehouseOfferTerms(physical).priceChf;
    const priceValue = warehousePrice && warehousePrice > 0 ? warehousePrice : electedPriceValue;
    if (!Number.isFinite(priceValue) || priceValue <= 0) {
      skippedInvalidPrice += 1;
      if (providerKey) skippedProviderKeys.push(providerKey);
      continue;
    }
    const price = Number.isFinite(priceValue) && priceValue > 0 ? priceValue.toFixed(2) : "";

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

    let effectiveStock = stockFor(physical);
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
    if (shelf) {
      effectiveStock = expressShelfPublishedStock(shelf, { deliveryType, computedStock: effectiveStock });
      if (shelf.mode === "express") {
        suggestedRetailPriceInclVat = shelf.srpInclVat.toFixed(2);
      } else if (shelf.srpInclVat != null) {
        suggestedRetailPriceInclVat = shelf.srpInclVat.toFixed(2);
      }
    }
    // Our own pair, or a price typed by hand: the StockX suggested price has nothing to do with it.
    const pairsInHouse = Number((gtinKey ? physicalByGtin.get(gtinKey)?.qty : 0) ?? 0);
    if (suggestedRetailPriceInclVat && (manualLock || pairsInHouse > 0)) {
      const near = suggestedRetailNearOurPrice({
        suggestedInclVat: parseNumber(suggestedRetailPriceInclVat),
        priceExVat: priceValue,
        vatRate,
      });
      if (near !== null) suggestedRetailPriceInclVat = near.toFixed(2);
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
      gtinKey,
      { scannedInWarehouse: physical?.route48h === true }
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
