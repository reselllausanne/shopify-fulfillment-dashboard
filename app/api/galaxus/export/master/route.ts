import { NextResponse } from "next/server";
import { loadWarehouseCarriedStxKeys } from "@/galaxus/exports/stxFeedGate";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { prisma } from "@/app/lib/prisma";
import { toCsv } from "@/galaxus/exports/csv";
import { accumulateBestCandidates, filterExportCandidates } from "@/galaxus/exports/gtinSelection";
import { loadGalaxusListingIdentities } from "@/galaxus/exports/listingAlias";
import {
  buildGalaxusAlternativeMasterRows,
  filterAlternativeProducts,
  loadAlternativeProductsForExport,
} from "@/galaxus/exports/alternative";
import {
  buildFeedMappingsWhere,
  createTrmFeedExclusionStats,
  recordTrmFeedExclusion,
  totalTrmFeedExclusions,
  trmFeedExclusionsHeaderValue,
} from "@/galaxus/exports/trmExport";
import { PARTNER_KEY_SELECT, partnerKeysLowerSet } from "@/galaxus/exports/partnerPricing";
import { pickGalaxusProductImageList } from "@/galaxus/exports/productImages";
import { attachAvailableStock } from "@/inventory/availableStock";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import { isStxMarketplacePublishableDeliveryType } from "@/galaxus/stx/variantPriceLanes";
import { isGalaxusSellableStock } from "@/galaxus/exports/feedEligibility";
import { loadGalaxusPhysicalStockByGtin } from "@/lib/warehouseChannelStock/feedOverlay";
import {
  isPhysicalMergeEnabled,
  mergePhysicalWithDropship,
  type PhysicalStockMap,
} from "@/shopify/inventory/physicalAvailability";
import {
  resolveGalaxusDescription,
  resolveGalaxusProductCategoryPath,
} from "@/galaxus/exports/productClassification";
import { readNoteText } from "@/galaxus/exports/masterSpecsFeed";
import { parseSupplierKeyFromVariantId } from "@/galaxus/exports/supplierKey";
import { extractKickdbClassificationSignals } from "@/galaxus/kickdb/classificationSignals";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ExportRow = Record<string, string>;

type KickDbPayload = {
  title?: string;
  primary_title?: string;
  secondary_title?: string;
  description?: string;
  brand?: string;
  model?: string;
  sku?: string;
  category?: string;
  secondary_category?: string;
  product_type?: string;
  breadcrumbs?: Array<{ value?: string }>;
  gallery?: string[];
  image?: string;
};

function sanitizeText(value?: string | null): string {
  if (!value) return "";
  return value.replace(/[™®©]/g, "").replace(/\s+/g, " ").trim();
}

function normalizeBrand(value?: string | null): string {
  const trimmed = sanitizeText(value);
  if (!trimmed) return "";
  return trimmed[0].toUpperCase() + trimmed.slice(1);
}

function stripBrandPrefix(name: string, brand: string): string {
  if (!name || !brand) return name;
  const lowerName = name.toLowerCase();
  const lowerBrand = brand.toLowerCase();
  if (lowerName.startsWith(lowerBrand)) {
    const remaining = name.slice(brand.length).trim();
    return remaining.replace(/^[\-–—:]+/, "").trim();
  }
  return name;
}

function stripToken(name: string, token: string): string {
  if (!name || !token) return name;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return name.replace(new RegExp(`\\b${escaped}\\b`, "gi"), "").replace(/\s+/g, " ").trim();
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max).trim();
}

function buildManufacturerKey(base: string, gtin: string | null, fallbackKey?: string | null): string {
  const cleanedBase = sanitizeText(base);
  const cleanedGtin = sanitizeText(gtin ?? "");
  const cleanedFallback = sanitizeText(fallbackKey ?? "");
  const suffix = cleanedGtin || cleanedFallback;
  if (!suffix) {
    return truncate(cleanedBase, 50);
  }
  const maxBaseLen = Math.max(0, 50 - suffix.length - 1);
  if (!cleanedBase || maxBaseLen <= 0) {
    return suffix;
  }
  return `${cleanedBase.slice(0, maxBaseLen)}-${suffix}`;
}

function stripParenthetical(text: string): string {
  return text.replace(/\s*\([^)]*\)\s*$/g, "").trim();
}

function stripGenderTokens(text: string): string {
  return text
    .replace(/\b(women's|womens|women|men's|mens|men|gs|youth|kids)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildProductTitle(
  payload: KickDbPayload | null,
  fallbackSku?: string | null,
  fallbackName?: string | null
): string {
  const brand = normalizeBrand(payload?.brand ?? "");
  const sku = sanitizeText(payload?.sku ?? "");
  const fallbackTitle = sanitizeText(fallbackName ?? "");
  const primary = sanitizeText(payload?.primary_title ?? "");
  const model = sanitizeText(payload?.model ?? "");
  const title = sanitizeText(payload?.title ?? "");
  const secondary = sanitizeText(payload?.secondary_title ?? "");

  let base = primary || model || title || fallbackTitle || fallbackSku || "";
  if (!base) return "";

  if (secondary && base.toLowerCase().endsWith(secondary.toLowerCase())) {
    base = base.slice(0, base.length - secondary.length).trim();
  }

  base = stripBrandPrefix(base, brand);
  base = stripParenthetical(base);
  base = stripGenderTokens(base);
  base = stripToken(base, brand);
  base = stripToken(base, secondary);
  base = stripToken(base, payload?.product_type ?? "");
  base = stripToken(base, payload?.category ?? "");
  if (sku) base = stripToken(base, sku);
  return truncate(base, 100);
}

function buildVariantName(
  payload: KickDbPayload | null,
  fallbackSku?: string | null,
  fallbackName?: string | null
): string {
  return buildProductTitle(payload, fallbackSku, fallbackName);
}

function buildProductCategory(
  payload: KickDbPayload | null,
  fallbackTitle?: string | null,
  rawJson?: unknown,
  brand?: string | null,
  sizeRaw?: string | null,
  supplierKey?: string | null,
  supplierProductType?: string | null
): string {
  const signals = extractKickdbClassificationSignals(rawJson);
  return resolveGalaxusProductCategoryPath({
    title: fallbackTitle ?? payload?.title ?? null,
    description: payload?.description ?? null,
    category: signals.category ?? payload?.category ?? null,
    secondaryCategory: signals.secondaryCategory ?? payload?.secondary_category ?? null,
    productType: signals.productType ?? payload?.product_type ?? null,
    breadcrumbs:
      signals.breadcrumbValues.length > 0
        ? signals.breadcrumbValues
        : payload?.breadcrumbs?.map((item) => item.value ?? "").filter(Boolean) ?? null,
    breadcrumbAliases: signals.breadcrumbAliases.length > 0 ? signals.breadcrumbAliases : null,
    brand: brand ?? payload?.brand ?? null,
    sizeRaw: sizeRaw ?? null,
    supplierKey: supplierKey ?? null,
    supplierProductType: supplierProductType ?? null,
  });
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object") {
    if ("toString" in value) {
      const parsed = Number.parseFloat(String(value));
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function dedupeCandidatesByProviderKey(candidates: any[]) {
  const seen = new Set<string>();
  const unique: any[] = [];
  for (const candidate of candidates) {
    const key = String(candidate?.providerKey ?? "");
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const all = ["1", "true", "yes"].includes((searchParams.get("all") ?? "").toLowerCase());
  const minimal = ["1", "true", "yes"].includes((searchParams.get("minimal") ?? "").toLowerCase());
  const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 500);
  const offset = Math.max(Number(searchParams.get("offset") ?? "0"), 0);
  const supplier = searchParams.get("supplier")?.trim();
  const stage = searchParams.get("stage") ?? "1";
  const includeWeight = stage === "2";
  const report = ["1", "true", "yes"].includes((searchParams.get("report") ?? "").toLowerCase());
  const providerKeys = (searchParams.get("providerKeys") ?? "")
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const mappingsWhere = buildFeedMappingsWhere(supplier, all);
  const providerKeyFilter = providerKeys.length > 0 ? { providerKey: { in: providerKeys } } : null;

  const headers = minimal
    ? ["ProviderKey", "Gtin", "BrandName"]
    : [
        "ProviderKey",
        "Gtin",
        "ManufacturerKey",
        "BrandName",
        "ProductCategory",
        "ProductTitle_de",
        "ProductTitle_en",
        "ProductTitle_ch",
        "VariantName",
        "LongDescription_de",
        "MainImageUrl",
        "ImageUrl_1",
        "ImageUrl_2",
      ];
  if (!minimal && includeWeight) headers.push("ProductWeight");

  const rows: ExportRow[] = [];
  const skippedProviderKeys: string[] = [];
  const trmExclusionStats = createTrmFeedExclusionStats();
  const exclusionStats: Record<string, number> = {
    MISSING_GTIN: 0,
    INVALID_GTIN: 0,
    ENRICHMENT_PENDING: 0,
    KICKDB_NOT_FOUND: 0,
    MISSING_PRODUCT_NAME: 0,
    MISSING_IMAGE: 0,
    INVALID_PRICE: 0,
    INVALID_PROVIDER_KEY: 0,
  };
  const exclusionSamples: Record<string, string[]> = Object.fromEntries(
    Object.keys(exclusionStats).map((key) => [key, []])
  );
  const recordExclude = (payload: { reason: string; mapping?: any; variant?: any }) => {
    const reason = String(payload?.reason ?? "UNKNOWN");
    if (!(reason in exclusionStats)) return;
    exclusionStats[reason] += 1;
    const sample =
      payload?.variant?.supplierVariantId ??
      payload?.mapping?.supplierVariantId ??
      payload?.mapping?.gtin ??
      "";
    if (sample && exclusionSamples[reason].length < 25) {
      exclusionSamples[reason].push(String(sample));
    }
  };
  const bestByGtin = new Map<string, any>();
  const pageSize = all ? 1000 : limit;
  let currentOffset = all ? 0 : offset;
  let lastBatch = 0;
  let cursorId: string | null = null;
  const prismaAny = prisma as any;
  const partners = await prismaAny.partner.findMany({ select: PARTNER_KEY_SELECT });
  const galaxusPartnerKeysLower = partnerKeysLowerSet(partners);
  const warehouseCarriedStxKeys = await loadWarehouseCarriedStxKeys();

  do {
    const baseWhere = {
      ...mappingsWhere,
      ...(providerKeyFilter ? providerKeyFilter : {}),
    };
    const whereClause = all && cursorId
      ? {
          ...baseWhere,
          id: { lt: cursorId },
        }
      : baseWhere;
    const mappings = await prismaAny.variantMapping.findMany({
      where: whereClause,
      include: {
        supplierVariant: true,
        ...(minimal ? {} : {
          kickdbVariant: {
            select: {
              id: true,
              product: {
                select: {
                  name: true,
                  brand: true,
                  description: true,
                  styleId: true,
                  rawJson: true,
                  retailPrice: true,
                },
              },
            },
          },
        }),
      },
      orderBy: [{ id: "desc" }],
      take: pageSize,
      ...(all ? {} : { skip: currentOffset }),
    });
    lastBatch = mappings.length;
    if (all && mappings.length > 0) {
      const last: any = mappings[mappings.length - 1];
      cursorId = last.id ?? null;
    }
    accumulateBestCandidates(mappings, bestByGtin, {
      keyBy: "gtin",
      requireProductName: false,
      requireImage: true,
      galaxusPartnerKeysLower,
      warehouseCarriedStxKeys,
      onExclude: (payload) => {
        recordExclude(payload);
        if (payload.supplierKey === "trm") {
          recordTrmFeedExclusion(trmExclusionStats, payload.reason);
        }
      },
    });
    currentOffset += pageSize;
  } while (all && lastBatch === pageSize);

  const candidates = dedupeCandidatesByProviderKey(Array.from(bestByGtin.values()));
  const { valid: filteredCandidates, invalidSupplierVariantIds } = filterExportCandidates(candidates);
  if (invalidSupplierVariantIds.length > 0 && !report) {
    return NextResponse.json(
      {
        ok: false,
        error: "ProviderKey/GTIN invariant failed",
        supplierVariantIds: invalidSupplierVariantIds.slice(0, 50),
      },
      { status: 409 }
    );
  }
  // Do not publish a *new* master identity after GTIN remap — Galaxus already has
  // the old ProviderKey. Stock/offer keep that listing alive via listingAlias.
  const listingIdentities = await loadGalaxusListingIdentities(
    filteredCandidates.map((c: any) => ({
      supplierVariantId: c?.variant?.supplierVariantId ?? c?.mapping?.supplierVariantId,
      providerKey: c?.providerKey,
    }))
  );
  const exportCandidates = filteredCandidates.filter((c: any) => {
    const svId = String(c?.variant?.supplierVariantId ?? c?.mapping?.supplierVariantId ?? "").trim();
    const identity = svId ? listingIdentities.get(svId) : undefined;
    if (!identity?.isAlias) return true;
    return String(c?.providerKey ?? "") === identity.listingProviderKey;
  });
  if (report) {
    return NextResponse.json({
      ok: true,
      scope: "master",
      counts: {
        candidatesByGtin: bestByGtin.size,
        dedupedByProviderKey: candidates.length,
        exportable: exportCandidates.length,
      },
      excluded: exclusionStats,
      excludedSamples: exclusionSamples,
      providerKeyMismatch: invalidSupplierVariantIds.length,
      trmExcluded: trmExclusionStats,
    });
  }
  const stockBySupplierVariantId = await attachAvailableStock(
    exportCandidates
      .map((candidate: any) => candidate?.variant)
      .filter((variant: any) => Boolean(variant))
  );
  const mergePhysical = isPhysicalMergeEnabled();
  let physicalByGtin: PhysicalStockMap = new Map();
  if (mergePhysical) {
    const gtins = exportCandidates
      .map((c: any) => String(c?.mapping?.gtin ?? "").trim())
      .filter((g: string) => g.length > 0);
    // Same pairs on hand as the stock and offer files: the warehouse module alone once its mirror is live.
    physicalByGtin = await loadGalaxusPhysicalStockByGtin(gtins);
  }
  for (const candidate of exportCandidates) {
    const mapping = candidate.mapping;
    const supplierVariant = candidate.variant as any;
    const product = candidate.product as any;
    const providerKey = candidate.providerKey ?? "";
    const sellPrice = Number(candidate.sellPriceExVat);
    if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
      if (providerKey) skippedProviderKeys.push(providerKey);
      continue;
    }
    const manualLock = Boolean(supplierVariant?.manualLock);
    if (manualLock) {
      const manualPrice = parseNumber(supplierVariant?.manualPrice);
      if (!manualPrice || manualPrice <= 0) continue;
    }

    const manualStockRaw = supplierVariant?.manualStock;
    const manualStock =
      manualStockRaw === null || manualStockRaw === undefined
        ? null
        : Number.parseInt(String(manualStockRaw), 10);
    const supplierVariantId = String(supplierVariant?.supplierVariantId ?? "");
    const availableStock = supplierVariantId
      ? stockBySupplierVariantId.get(supplierVariantId)
      : undefined;
    const baseStock = Number.parseInt(String(supplierVariant?.stock ?? 0), 10);
    const lockedStock = resolveManualLockStock({
      manualLock,
      manualStock,
      supplierVariantId,
      providerKey,
    });
    const rawStock =
      availableStock !== undefined
        ? availableStock
        : lockedStock !== null
          ? lockedStock
          : baseStock;
    const isStx = supplierVariantId.startsWith("stx_") || providerKey.startsWith("STX_");
    const deliveryType = String(supplierVariant?.deliveryType ?? "");
    const gtinKey = String(candidate?.mapping?.gtin ?? "").trim();
    const physical = gtinKey ? physicalByGtin.get(gtinKey) : undefined;
    const hasPhysicalStock = Boolean(mergePhysical && physical && physical.qty > 0);
    const isStxPublishableByDelivery = !isStx || isStxMarketplacePublishableDeliveryType(deliveryType, {
      slug: product?.urlKey ?? null,
      product,
      productName: supplierVariant?.supplierProductName ?? product?.name ?? null,
    });
    const dropshipDelisted = isStx && !(isStxPublishableByDelivery || hasPhysicalStock);
    const dropshipStock = isStx && isStxPublishableByDelivery
      ? publishStxStockFromAsks(rawStock)
      : isStx
        ? 0
        : rawStock;
    let effectiveStock = dropshipStock;
    if (mergePhysical && physical && physical.qty > 0) {
      const merged = mergePhysicalWithDropship({
        dropshipStock,
        physicalQty: physical.qty,
        dropshipDelisted,
        liquidationLocked: manualLock,
      });
      effectiveStock = merged.finalStock;
    }
    if (!Number.isFinite(effectiveStock) || effectiveStock <= 0) continue;
    if (
      !isGalaxusSellableStock(effectiveStock, {
        supplierKey: (candidate as any)?.mapping?.supplierKey ?? null,
        supplierVariantId,
        providerKey,
      })
    ) {
      continue;
    }

    const supplierName = sanitizeText(
      supplierVariant?.supplierProductName ?? supplierVariant?.productName ?? ""
    );
    const fallbackTitle = sanitizeText(
      supplierName ||
        supplierVariant?.supplierSku ||
        mapping.gtin ||
        providerKey ||
        supplierVariant?.supplierVariantId ||
        ""
    );
    const supplierBrand = normalizeBrand(
      supplierVariant?.supplierBrand ?? supplierVariant?.brand ?? product?.brand ?? ""
    );
    if (!supplierBrand) continue;
    const images = pickGalaxusProductImageList(supplierVariant ?? {});
    if (!images.length) continue;
    const resolvedGtin = String(candidate.gtin ?? mapping.gtin ?? supplierVariant?.gtin ?? "").trim();
    if (minimal) {
      rows.push({
        ProviderKey: providerKey,
        Gtin: resolvedGtin,
        BrandName: supplierBrand,
      });
      continue;
    }
    const payload = product?.name || product?.brand || product?.description
      ? ({
          title: product?.name ?? undefined,
          brand: product?.brand ?? undefined,
          sku: product?.styleId ?? supplierVariant?.supplierSku ?? supplierVariant?.externalSku ?? undefined,
          description: product?.description ?? undefined,
        } as KickDbPayload)
      : null;
    const title = fallbackTitle;
    const variantName = fallbackTitle;
    const rawKickdbJson = (product as any)?.rawJson ?? null;
    const brandForClassify = supplierBrand || payload?.brand || product?.brand || null;
    // Same inputs as the daily file (masterSpecsFeed.ts): without them a skirt of Tally Weijl left here as a shirt.
    const supplierKey = parseSupplierKeyFromVariantId(String(supplierVariant?.supplierVariantId ?? ""));
    const supplierProductType = supplierVariant?.supplierProductType ?? null;
    const category = buildProductCategory(
      payload,
      fallbackTitle,
      rawKickdbJson,
      brandForClassify,
      supplierVariant?.sizeRaw ?? null,
      supplierKey,
      supplierProductType
    );
    const signals = extractKickdbClassificationSignals(rawKickdbJson);
    const description = resolveGalaxusDescription({
      description: payload?.description ?? readNoteText(supplierVariant?.manualNote, "descriptionText") ?? null,
      title: fallbackTitle,
      brand: brandForClassify,
      category: signals.category ?? payload?.category ?? null,
      secondaryCategory: signals.secondaryCategory ?? payload?.secondary_category ?? null,
      productType: signals.productType ?? payload?.product_type ?? null,
      breadcrumbs:
        signals.breadcrumbValues.length > 0
          ? signals.breadcrumbValues
          : payload?.breadcrumbs?.map((item) => item.value ?? "").filter(Boolean) ?? null,
      breadcrumbAliases: signals.breadcrumbAliases.length > 0 ? signals.breadcrumbAliases : null,
      sizeRaw: supplierVariant?.sizeRaw ?? null,
      supplierKey,
      supplierProductType,
    });

    const manufacturerBase =
      payload?.sku ?? product?.styleId ?? supplierVariant?.supplierSku ?? supplierVariant?.externalSku ?? "";
    const manufacturerKey = buildManufacturerKey(
      manufacturerBase,
      resolvedGtin || null,
      mapping.providerKey ?? null
    );

    const row: ExportRow = {
      ProviderKey: providerKey,
      Gtin: resolvedGtin,
      ManufacturerKey: manufacturerKey,
      BrandName: supplierBrand || normalizeBrand(payload?.brand ?? product?.brand ?? ""),
      ProductCategory: category,
      ProductTitle_de: title,
      ProductTitle_en: title,
      ProductTitle_ch: title,
      VariantName: variantName,
      LongDescription_de: description,
      MainImageUrl: images[0] ?? "",
      ImageUrl_1: images[1] ?? "",
      ImageUrl_2: images[2] ?? "",
    };
    if (includeWeight) {
      const weightValue = supplierVariant?.weightGrams ?? 1000;
      row.ProductWeight = Number.isFinite(weightValue) ? String(weightValue) : "1000";
    }
    rows.push(row);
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
      galaxusHardRemove: true,
      normalByGtin,
      normalByProviderKey,
    });
    const altRows = buildGalaxusAlternativeMasterRows(exportable, { minimal, includeWeight });
    finalRows = [...rows, ...altRows];
    if (finalRows.length < rows.length) {
      return NextResponse.json(
        { ok: false, error: "Alternative merge would shrink export rows." },
        { status: 409 }
      );
    }
  }

  const csv = toCsv(headers, finalRows);
  const filename = `galaxus-master-${supplier ?? "all"}-${Date.now()}.csv`;
  const trmExcluded = totalTrmFeedExclusions(trmExclusionStats);
  if (trmExcluded > 0) {
    console.info("[GALAXUS][EXPORT][MASTER][TRM] Excluded rows", trmExclusionStats);
  }
  if (skippedProviderKeys.length > 0) {
    console.info("[GALAXUS][EXPORT][MASTER] Skipped invalid price", {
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
    },
  });
}
