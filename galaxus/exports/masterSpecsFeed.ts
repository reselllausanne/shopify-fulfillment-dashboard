import { resolveManualLockStock } from "@/inventory/manualLockStock";
import {
  buildGalaxusAlternativeMasterRows,
  buildGalaxusAlternativeSpecRows,
  filterAlternativeProducts,
  loadAlternativeProductsForExport,
} from "@/galaxus/exports/alternative";
import {
  hydrateExportCandidateKickdbRawJson,
  loadMasterAndSpecsExportCandidates,
  type FeedExportCandidate,
} from "@/galaxus/exports/feedMappingLoader";
import {
  buildMasterSpecsValidationReport,
  countCriticalGtinIssues,
} from "@/galaxus/exports/feedValidation";
import { galaxusBrandName } from "@/galaxus/exports/brandNames";
import { pickGalaxusProductImageList } from "@/galaxus/exports/productImages";
import { publishStxStockFromAsks } from "@/galaxus/stx/stockPublish";
import {
  expressShelfPublishedStock,
  readExpressShelfStandardAsks,
  resolveExpressShelfFeed,
} from "@/galaxus/stx/expressShelfLock";
import { isStxMarketplacePublishableDeliveryType } from "@/galaxus/stx/variantPriceLanes";
import { isGalaxusSellableStock } from "@/galaxus/exports/feedEligibility";
import {
  resolveGalaxusDescription,
  resolveGalaxusProductCategoryPath,
} from "@/galaxus/exports/productClassification";
import { buildGalaxusSizeSpecRow, GALAXUS_CLOTHING_SIZE_KEY, isOwnGarmentSizeKey } from "@/galaxus/exports/sizeSpecifications";
import { feedSizeOf } from "@/galaxus/exports/nerShoeSize";
import { buildLightingSpecRows } from "@/galaxus/exports/lightingSpecs";
import { extractKickdbClassificationSignals } from "@/galaxus/kickdb/classificationSignals";
import { parseSupplierKeyFromVariantId } from "@/galaxus/exports/supplierKey";
import {
  galaxusHardRemovedSuppliers,
  isHardRemovedProviderKey,
} from "@/galaxus/exports/hardRemovedSuppliers";
import { attachAvailableStock } from "@/inventory/availableStock";

/** Hard-removed suppliers (see hardRemovedSuppliers.ts) stay out of master/specs, not only stock/offer. */
function skipDisabledSupplierInMasterSpecs(
  providerKey: string | null | undefined,
  supplierVariantId: string | null | undefined
): boolean {
  const removed = galaxusHardRemovedSuppliers();
  if (removed.size === 0) return false;
  if (isHardRemovedProviderKey(providerKey, removed)) return true;
  return removed.has(parseSupplierKeyFromVariantId(String(supplierVariantId ?? "")) ?? "");
}
import {
  isPhysicalMergeEnabled,
  loadPhysicalMirrorStockByGtin,
  mergePhysicalWithDropship,
  type PhysicalStockMap,
} from "@/shopify/inventory/physicalAvailability";
import { classifyGalaxusProductKind, isNerWithoutCategory } from "@/galaxus/exports/productClassification";
import {
  appendGradedTradingCardToTitle,
  extractGradedTradingCardLabel,
  gradedTradingCardDescriptionSuffix,
} from "@/galaxus/exports/gradedTradingCardFeed";

type ExportRow = Record<string, string>;

type KickDbPayload = {
  title?: string;
  brand?: string;
  sku?: string;
  description?: string;
  category?: string;
  secondary_category?: string;
  product_type?: string;
  breadcrumbs?: Array<{ value?: string }>;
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

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max).trim();
}

function buildManufacturerKey(base: string, gtin: string | null, fallbackKey?: string | null): string {
  const cleanedBase = sanitizeText(base);
  const cleanedGtin = sanitizeText(gtin ?? "");
  const cleanedFallback = sanitizeText(fallbackKey ?? "");
  const suffix = cleanedGtin || cleanedFallback;
  if (!suffix) return truncate(cleanedBase, 50);
  const maxBaseLen = Math.max(0, 50 - suffix.length - 1);
  if (!cleanedBase || maxBaseLen <= 0) return suffix;
  return `${cleanedBase.slice(0, maxBaseLen)}-${suffix}`;
}

/** Galaxus refuses names over 100 characters ("Product name is too long"); 1,299 left like that on 29.12.2026. */
export const GALAXUS_TITLE_MAX = 100;
export function shortenGalaxusTitle(title: string): string {
  if (title.length <= GALAXUS_TITLE_MAX) return title;
  const cut = title.slice(0, GALAXUS_TITLE_MAX + 1);
  const at = cut.lastIndexOf(" ");
  return (at >= 60 ? cut.slice(0, at) : title.slice(0, GALAXUS_TITLE_MAX)).replace(/[\s,;:/&(–-]+$/, "");
}

function buildProductCategory(
  payload: KickDbPayload | null,
  fallbackTitle?: string | null,
  brand?: string | null,
  rawJson?: unknown,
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
  if (value && typeof value === "object" && "toString" in value) {
    const parsed = Number.parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickTrait(traits: any, keys: string[]) {
  if (!traits) return null;
  const list = Array.isArray(traits) ? traits : traits.traits ?? traits;
  const traitArray = Array.isArray(list) ? list : [];
  const lowerKeys = keys.map((key) => key.toLowerCase());
  for (const entry of traitArray) {
    const entryKey = String(entry?.name ?? entry?.key ?? entry?.attribute ?? "").toLowerCase();
    if (!entryKey) continue;
    if (lowerKeys.some((key) => entryKey.includes(key))) {
      const value = entry?.value ?? entry?.values ?? entry?.displayValue ?? entry?.text;
      if (Array.isArray(value)) return String(value[0] ?? "");
      if (value !== null && value !== undefined) return String(value);
    }
  }
  return null;
}

/** A text the scraper wrote in manualNote: `descriptionText` (Reichelt, Companys, Tally Weijl), `material`. */
export function readNoteText(manualNote: unknown, field: "descriptionText" | "material"): string | null {
  if (!manualNote || typeof manualNote !== "string") return null;
  try {
    const value = JSON.parse(manualNote)?.[field];
    return typeof value === "string" ? value.trim() || null : null;
  } catch {
    return null;
  }
}

export function buildMasterRowsFromCandidates(
  exportCandidates: FeedExportCandidate[],
  stockBySupplierVariantId: Map<string, number>,
  includeWeight: boolean,
  mergePhysical: boolean,
  physicalByGtin: PhysicalStockMap
): ExportRow[] {
  const rows: ExportRow[] = [];
  for (const candidate of exportCandidates) {
    const mapping = candidate.mapping;
    const supplierVariant = candidate.variant as any;
    const product = candidate.product as any;
    const providerKey = candidate.providerKey ?? "";
    const earlySupplierVariantId = String(supplierVariant?.supplierVariantId ?? "");
    if (skipDisabledSupplierInMasterSpecs(providerKey, earlySupplierVariantId)) continue;
    const sellPrice = Number(candidate.sellPriceExVat);
    if (!Number.isFinite(sellPrice) || sellPrice <= 0) continue;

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
    const availableStock = supplierVariantId ? stockBySupplierVariantId.get(supplierVariantId) : undefined;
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
    const dropshipStock =
      isStx && isStxPublishableByDelivery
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
    const shelf = resolveExpressShelfFeed({
      providerKey,
      gtin: gtinKey || supplierVariant?.gtin,
      manualStock,
      standardBuyPrice: supplierVariant?.standardBuyPrice,
      standardSuggestedRetailInclVat: supplierVariant?.standardSuggestedRetailPriceInclVat,
      standardAsks: readExpressShelfStandardAsks(supplierVariant?.manualNote),
      deliveryType,
      variantStock: baseStock,
    });
    if (shelf) {
      effectiveStock = expressShelfPublishedStock(shelf, { deliveryType, computedStock: effectiveStock });
    }
    if (!Number.isFinite(effectiveStock) || effectiveStock <= 0) continue;
    // GLD MOQ 3: never add assortment rows that cannot fill a min order (stock 1–2 → Galaxus OOS).
    if (
      !isGalaxusSellableStock(effectiveStock, {
        supplierKey: mapping?.supplierKey ?? null,
        supplierVariantId,
        providerKey,
        manualNote: supplierVariant?.manualNote ?? null,
      })
    ) {
      continue;
    }

    const images = pickGalaxusProductImageList(supplierVariant ?? {});
    if (!images.length) continue;

    const supplierName = sanitizeText(supplierVariant?.supplierProductName ?? "");
    const fallbackTitle = sanitizeText(
      supplierName ||
        supplierVariant?.supplierSku ||
        mapping.gtin ||
        providerKey ||
        supplierVariantId ||
        ""
    );
    const supplierBrand = normalizeBrand(
      supplierVariant?.supplierBrand ?? product?.brand ?? ""
    );
    if (!supplierBrand) continue;
    const resolvedGtin = String(candidate.gtin ?? mapping.gtin ?? supplierVariant?.gtin ?? "").trim();
    const sizeRaw = feedSizeOf({ sizeRaw: supplierVariant?.sizeRaw, supplierVariantId, brand: supplierBrand, title: fallbackTitle }).size;
    const payload =
      product?.name || product?.brand || product?.description
        ? ({
            title: product?.name ?? undefined,
            brand: product?.brand ?? undefined,
            sku: product?.styleId ?? supplierVariant?.supplierSku ?? undefined,
            description: product?.description ?? undefined,
          } as KickDbPayload)
        : null;
    const title = appendGradedTradingCardToTitle(fallbackTitle, supplierVariant?.sizeRaw ?? null);
    const feedTitle = shortenGalaxusTitle(title);
    const rawKickdbJson = (product as any)?.rawJson ?? null;
    const supplierKey = parseSupplierKeyFromVariantId(supplierVariantId);
    const supplierProductType = supplierVariant?.supplierProductType ?? null;
    const category = buildProductCategory(
      payload,
      fallbackTitle,
      supplierBrand || payload?.brand || product?.brand || null,
      rawKickdbJson,
      sizeRaw,
      supplierKey,
      supplierProductType
    );
    const signals = extractKickdbClassificationSignals(rawKickdbJson);
    if (
      isNerWithoutCategory({
        title: fallbackTitle,
        brand: supplierBrand || payload?.brand || product?.brand || null,
        sizeRaw,
        supplierKey,
        productType: signals.productType ?? null,
        breadcrumbAliases: signals.breadcrumbAliases,
      })
    ) {
      continue;
    }
    const noteDescription = readNoteText(supplierVariant?.manualNote, "descriptionText");
    let description = resolveGalaxusDescription({
      description: payload?.description ?? noteDescription ?? null,
      title: fallbackTitle,
      brand: supplierBrand || payload?.brand || product?.brand || null,
      category: signals.category ?? payload?.category ?? null,
      secondaryCategory: signals.secondaryCategory ?? payload?.secondary_category ?? null,
      productType: signals.productType ?? payload?.product_type ?? null,
      breadcrumbs:
        signals.breadcrumbValues.length > 0
          ? signals.breadcrumbValues
          : payload?.breadcrumbs?.map((item) => item.value ?? "").filter(Boolean) ?? null,
      breadcrumbAliases: signals.breadcrumbAliases.length > 0 ? signals.breadcrumbAliases : null,
      sizeRaw,
      supplierKey,
      supplierProductType,
    });
    const gradeDescriptionSuffix = gradedTradingCardDescriptionSuffix(supplierVariant?.sizeRaw ?? null);
    if (gradeDescriptionSuffix) {
      description = description
        ? `${description}\n\n${gradeDescriptionSuffix}`
        : gradeDescriptionSuffix;
    }
    const manufacturerBase = payload?.sku ?? product?.styleId ?? supplierVariant?.supplierSku ?? "";
    const manufacturerKey = buildManufacturerKey(
      manufacturerBase,
      resolvedGtin || null,
      mapping.providerKey ?? null
    );

    const row: ExportRow = {
      ProviderKey: providerKey,
      Gtin: resolvedGtin,
      ManufacturerKey: manufacturerKey,
      BrandName: galaxusBrandName(supplierBrand || normalizeBrand(payload?.brand ?? product?.brand ?? "")),
      ProductCategory: category,
      ProductTitle_de: feedTitle,
      ProductTitle_en: feedTitle,
      ProductTitle_ch: feedTitle,
      VariantName: feedTitle,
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
  return rows;
}

export function buildSpecsRowsFromCandidates(exportCandidates: FeedExportCandidate[]): ExportRow[] {
  const rows: ExportRow[] = [];
  for (const candidate of exportCandidates) {
    const variant = candidate.variant as any;
    const product = candidate.product as any;
    const providerKey = candidate.providerKey;
    if (!providerKey) continue;
    if (skipDisabledSupplierInMasterSpecs(providerKey, variant?.supplierVariantId)) continue;
    const traits = product?.traitsJson ?? null;
    const specSignals = extractKickdbClassificationSignals((product as any)?.rawJson ?? null);
    const specSupplierKey = parseSupplierKeyFromVariantId(String(variant?.supplierVariantId ?? ""));
    const size = feedSizeOf({
      sizeRaw: variant?.sizeRaw,
      supplierVariantId: variant?.supplierVariantId,
      brand: variant?.supplierBrand ?? product?.brand ?? null,
      title: variant?.supplierProductName ?? product?.name ?? null,
    });
    if (
      isNerWithoutCategory({
        title: variant?.supplierProductName ?? product?.name ?? null,
        brand: variant?.supplierBrand ?? product?.brand ?? null,
        sizeRaw: size.size,
        supplierKey: specSupplierKey,
        productType: specSignals.productType,
        breadcrumbAliases: specSignals.breadcrumbAliases,
      })
    ) {
      continue;
    }
    const sizeSpecRow = buildGalaxusSizeSpecRow({
      providerKey,
      sizeRaw: size.size,
      // "8.5" again, which would be read as a US size
      sizeNormalized: size.converted || size.unproven ? null : (variant?.sizeNormalized ?? null),
      supplierTitle: variant?.supplierProductName ?? null,
      supplierSku: variant?.supplierSku ?? null,
      kickdbTitle: product?.name ?? null,
      kickdbDescription: product?.description ?? null,
      breadcrumbAliases: specSignals.breadcrumbAliases,
      productType: specSignals.productType,
      brand: variant?.supplierBrand ?? product?.brand ?? null,
      supplierKey: specSupplierKey,
      supplierProductType: variant?.supplierProductType ?? null,
    });
    if (sizeSpecRow) {
      rows.push(sizeSpecRow);
      // Outside NER, trousers, gloves, socks… went out as "Clothing size" until 2026-12-28; Galaxus asks for their own key.
      // Both are sent, so a product already accepted keeps the size it has.
      if (specSupplierKey !== "ner" && isOwnGarmentSizeKey(sizeSpecRow.SpecificationKey)) {
        rows.push({ ...sizeSpecRow, SpecificationKey: GALAXUS_CLOTHING_SIZE_KEY });
      }
    }
    const exportKind = classifyGalaxusProductKind({
      title: variant?.supplierProductName ?? product?.name ?? null,
      brand: variant?.supplierBrand ?? product?.brand ?? null,
      supplierKey: specSupplierKey,
      supplierProductType: variant?.supplierProductType ?? null,
      productType: specSignals.productType,
      breadcrumbAliases: specSignals.breadcrumbAliases,
    });
    if (
      exportKind === "light_bulb" ||
      exportKind === "home_lamp" ||
      exportKind === "camping_lamp" ||
      exportKind === "flashlight" ||
      exportKind === "headlamp"
    ) {
      rows.push(
        ...buildLightingSpecRows({
          providerKey,
          title: variant?.supplierProductName ?? product?.name ?? null,
        })
      );
    }
    const supplierBrand = variant?.supplierBrand ?? null;
    if (supplierBrand || product?.brand) {
      rows.push({
        ProviderKey: providerKey,
        SpecificationKey: "Brand",
        SpecificationValue: galaxusBrandName(String(supplierBrand || product.brand)),
      });
    }
    const color =
      pickTrait(traits, ["color", "colour"]) || String(variant?.supplierColorway ?? "").trim() || null;
    const gender =
      pickTrait(traits, ["gender", "sex", "target"]) || String(variant?.supplierGender ?? "").trim() || null;
    const material = pickTrait(traits, ["material"]) || readNoteText(variant?.manualNote, "material");
    if (color) {
      rows.push({ ProviderKey: providerKey, SpecificationKey: "Color", SpecificationValue: color });
    }
    if (gender) {
      rows.push({ ProviderKey: providerKey, SpecificationKey: "Target group", SpecificationValue: gender });
    }
    if (material) {
      rows.push({ ProviderKey: providerKey, SpecificationKey: "Material", SpecificationValue: material });
    }
    const gradeLabel = extractGradedTradingCardLabel(variant?.sizeRaw ?? null);
    if (gradeLabel) {
      rows.push({
        ProviderKey: providerKey,
        SpecificationKey: "Grade",
        SpecificationValue: gradeLabel,
      });
    }
  }
  rows.sort((a, b) => a.ProviderKey.localeCompare(b.ProviderKey));
  return rows;
}

export type MasterSpecsFeedExportResult = {
  masterHeaders: string[];
  specsHeaders: string[];
  masterRows: ExportRow[];
  specsRows: ExportRow[];
  masterCount: number;
  specsCount: number;
  report: ReturnType<typeof buildMasterSpecsValidationReport>;
  criticalGtinIssues: number;
  invalidSupplierVariantIds: string[];
};

export async function buildMasterSpecsFeedExport(params: {
  supplier?: string | null;
  limit?: number | null;
  providerKeys?: string[];
  includeWeight?: boolean;
}): Promise<MasterSpecsFeedExportResult> {
  const { supplier, limit, providerKeys = [], includeWeight = false } = params;
  const all = !limit;
  const wallStarted = Date.now();
  const mark = (step: string, extra?: Record<string, unknown>) => {
    console.info("[GALAXUS][MASTER] step", { step, ms: Date.now() - wallStarted, ...extra });
  };

  mark("load-candidates:start");
  const loaded = await loadMasterAndSpecsExportCandidates({
    supplier,
    all,
    limit: limit ?? undefined,
    providerKeys,
    // Production push: skip TRM diagnostic WHERE bloat — exclusions still applied in accumulate.
    includeTrmDiagnostics: false,
  });
  mark("load-candidates:done", {
    master: loaded.masterExportCandidates.length,
    specs: loaded.specsExportCandidates.length,
  });

  if (loaded.invalidSupplierVariantIds.length > 0) {
    throw new Error(
      `ProviderKey/GTIN invariant failed (${loaded.invalidSupplierVariantIds.slice(0, 5).join(", ")})`
    );
  }

  // One hydrate over the union — master∩specs share almost all KickDB product IDs.
  mark("hydrate-rawJson:start");
  const hydrate = await hydrateExportCandidateKickdbRawJson(
    loaded.masterExportCandidates,
    loaded.specsExportCandidates
  );
  mark("hydrate-rawJson:done", hydrate);

  mark("attach-stock:start");
  const stockBySupplierVariantId = await attachAvailableStock(
    loaded.masterExportCandidates.map((candidate) => candidate.variant).filter(Boolean)
  );
  mark("attach-stock:done", { stocked: stockBySupplierVariantId.size });
  const mergePhysical = isPhysicalMergeEnabled();
  let physicalByGtin: PhysicalStockMap = new Map();
  if (mergePhysical) {
    const gtins = loaded.masterExportCandidates
      .map((candidate) => String(candidate?.mapping?.gtin ?? "").trim())
      .filter((g) => g.length > 0);
    physicalByGtin = await loadPhysicalMirrorStockByGtin(gtins);
  }

  mark("build-rows:start");
  let masterRows = buildMasterRowsFromCandidates(
    loaded.masterExportCandidates,
    stockBySupplierVariantId,
    includeWeight,
    mergePhysical,
    physicalByGtin
  );
  let specsRows = buildSpecsRowsFromCandidates(loaded.specsExportCandidates);
  mark("build-rows:done", { masterRows: masterRows.length, specsRows: specsRows.length });

  const allowAlternatives = !supplier || supplier.toLowerCase() === "ner";
  if (allowAlternatives) {
    const normalByGtin = new Map<string, number>();
    const normalByProviderKey = new Map<string, number>();
    for (const candidate of loaded.specsExportCandidates) {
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
    masterRows = [...masterRows, ...buildGalaxusAlternativeMasterRows(exportable, { minimal: false, includeWeight })];
    specsRows = [...specsRows, ...buildGalaxusAlternativeSpecRows(exportable)];
    specsRows.sort((a, b) => a.ProviderKey.localeCompare(b.ProviderKey));
  }

  const masterHeaders = includeWeight
    ? [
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
        "ProductWeight",
      ]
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
  const specsHeaders = ["ProviderKey", "SpecificationKey", "SpecificationValue"];
  mark("validate:start");
  const report = buildMasterSpecsValidationReport(masterRows, specsRows);
  mark("validate:done");

  // CSV serialization is deferred to the caller (runFeedUpload) and streamed straight
  // to disk. Returning rows instead of an 800MB Buffer lets the candidate + rawJson
  // graph GC as this function returns, so the two never coexist in the heap.
  mark("rows-ready", { masterRows: masterRows.length, specsRows: specsRows.length });

  return {
    masterHeaders,
    specsHeaders,
    masterRows,
    specsRows,
    masterCount: masterRows.length,
    specsCount: specsRows.length,
    report,
    criticalGtinIssues: countCriticalGtinIssues(report),
    invalidSupplierVariantIds: loaded.invalidSupplierVariantIds,
  };
}
