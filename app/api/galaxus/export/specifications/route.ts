import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { toCsv } from "@/galaxus/exports/csv";
import { accumulateBestCandidates, filterExportCandidates } from "@/galaxus/exports/gtinSelection";
import { loadGalaxusListingIdentities } from "@/galaxus/exports/listingAlias";
import {
  buildGalaxusAlternativeSpecRows,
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
import { buildGalaxusSizeSpecRow, GALAXUS_CLOTHING_SIZE_KEY, isOwnGarmentSizeKey } from "@/galaxus/exports/sizeSpecifications";
import { parseSupplierKeyFromVariantId } from "@/galaxus/exports/supplierKey";
import { extractKickdbClassificationSignals } from "@/galaxus/kickdb/classificationSignals";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ExportRow = Record<string, string>;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const all = ["1", "true", "yes"].includes((searchParams.get("all") ?? "").toLowerCase());
  const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 1000);
  const offset = Math.max(Number(searchParams.get("offset") ?? "0"), 0);
  const supplier = searchParams.get("supplier")?.trim();
  const report = ["1", "true", "yes"].includes((searchParams.get("report") ?? "").toLowerCase());
  const providerKeys = (searchParams.get("providerKeys") ?? "")
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const mappingsWhere = buildFeedMappingsWhere(supplier, all);
  const providerKeyFilter = providerKeys.length > 0 ? { providerKey: { in: providerKeys } } : null;

  const rows: ExportRow[] = [];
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

  const pickTrait = (traits: any, keys: string[]) => {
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
  };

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
        kickdbVariant: {
          select: {
            id: true,
            product: {
              select: {
                brand: true,
                traitsJson: true,
                name: true,
                description: true,
                rawJson: true,
              },
            },
          },
        },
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
      requireImage: false,
      galaxusPartnerKeysLower,
      onExclude: (payload) => {
        recordExclude(payload);
        if (payload.supplierKey === "trm") {
          recordTrmFeedExclusion(trmExclusionStats, payload.reason);
        }
      },
    });

    currentOffset += pageSize;
  } while (all && lastBatch === pageSize);

  const candidates = Array.from(bestByGtin.values());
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
  // Same as master: do not attach specs under a remapped ProviderKey Galaxus never ingested.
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
  const specStats = {
    exportable: exportCandidates.length,
    withSpecs: 0,
    withoutSpecs: 0,
    totalRows: 0,
    missingTraits: {
      size: 0,
      brand: 0,
      color: 0,
      gender: 0,
      material: 0,
    },
    missingSpecSamples: [] as string[],
  };
  for (const candidate of exportCandidates) {
    const mapping = candidate.mapping;
    const variant = candidate.variant as any;
    const product = candidate.product as any;
    const providerKey = candidate.providerKey;
    if (!providerKey) continue;
    const traits = product?.traitsJson ?? null;

    let rowsAdded = 0;
    const signals = extractKickdbClassificationSignals((product as any)?.rawJson ?? null);
    const specSupplierKey = parseSupplierKeyFromVariantId(String(variant?.supplierVariantId ?? ""));
    const sizeSpecRow = buildGalaxusSizeSpecRow({
      providerKey,
      sizeRaw: variant?.sizeRaw ?? null,
      sizeNormalized: variant?.sizeNormalized ?? null,
      supplierTitle: variant?.supplierProductName ?? null,
      supplierSku: variant?.supplierSku ?? null,
      kickdbTitle: product?.name ?? null,
      kickdbDescription: product?.description ?? null,
      breadcrumbAliases: signals.breadcrumbAliases,
      productType: signals.productType,
      brand: variant?.supplierBrand ?? product?.brand ?? null,
      supplierKey: specSupplierKey,
      supplierProductType: variant?.supplierProductType ?? null,
    });
    if (sizeSpecRow) {
      rowsAdded += 1;
      if (!report) {
        rows.push(sizeSpecRow);
        // Both keys, as in the daily file (masterSpecsFeed.ts).
        if (specSupplierKey !== "ner" && isOwnGarmentSizeKey(sizeSpecRow.SpecificationKey)) {
          rows.push({ ...sizeSpecRow, SpecificationKey: GALAXUS_CLOTHING_SIZE_KEY });
        }
      }
    } else {
      specStats.missingTraits.size += 1;
    }
    const supplierBrand = variant?.supplierBrand ?? variant?.brand ?? null;
    if (supplierBrand || product?.brand) {
      rowsAdded += 1;
      if (!report) {
        rows.push({
          ProviderKey: providerKey,
          SpecificationKey: "Brand",
          SpecificationValue: supplierBrand || product.brand,
        });
      }
    } else {
      specStats.missingTraits.brand += 1;
    }

    const color =
      pickTrait(traits, ["color", "colour"]) || String(variant?.supplierColorway ?? "").trim() || null;
    const gender =
      pickTrait(traits, ["gender", "sex", "target"]) || String(variant?.supplierGender ?? "").trim() || null;
    const material = pickTrait(traits, ["material"]);

    if (color) {
      rowsAdded += 1;
      if (!report) {
        rows.push({
          ProviderKey: providerKey,
          SpecificationKey: "Color",
          SpecificationValue: color,
        });
      }
    } else {
      specStats.missingTraits.color += 1;
    }
    if (gender) {
      rowsAdded += 1;
      if (!report) {
        rows.push({
          ProviderKey: providerKey,
          SpecificationKey: "Target group",
          SpecificationValue: gender,
        });
      }
    } else {
      specStats.missingTraits.gender += 1;
    }
    if (material) {
      rowsAdded += 1;
      if (!report) {
        rows.push({
          ProviderKey: providerKey,
          SpecificationKey: "Material",
          SpecificationValue: material,
        });
      }
    } else {
      specStats.missingTraits.material += 1;
    }
    if (rowsAdded > 0) {
      specStats.withSpecs += 1;
      specStats.totalRows += rowsAdded;
    } else {
      specStats.withoutSpecs += 1;
      if (specStats.missingSpecSamples.length < 25) {
        specStats.missingSpecSamples.push(providerKey);
      }
    }
  }
  if (report) {
    return NextResponse.json({
      ok: true,
      scope: "specs",
      counts: specStats,
      excluded: exclusionStats,
      excludedSamples: exclusionSamples,
      providerKeyMismatch: invalidSupplierVariantIds.length,
      trmExcluded: trmExclusionStats,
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
      galaxusHardRemove: true,
      normalByGtin,
      normalByProviderKey,
    });
    const altRows = buildGalaxusAlternativeSpecRows(exportable);
    finalRows = [...rows, ...altRows];
    if (finalRows.length < rows.length) {
      return NextResponse.json(
        { ok: false, error: "Alternative merge would shrink export rows." },
        { status: 409 }
      );
    }
  }
  finalRows.sort((a, b) => a.ProviderKey.localeCompare(b.ProviderKey));

  const headers = ["ProviderKey", "SpecificationKey", "SpecificationValue"];
  const csv = toCsv(headers, finalRows);
  const filename = `galaxus-specifications-${supplier ?? "all"}-${Date.now()}.csv`;
  const trmExcluded = totalTrmFeedExclusions(trmExclusionStats);
  if (trmExcluded > 0) {
    console.info("[GALAXUS][EXPORT][SPECS][TRM] Excluded rows", trmExclusionStats);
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
