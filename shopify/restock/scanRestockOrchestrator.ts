import { pickPersistedKickdbSizes, pickString } from "@/galaxus/kickdb/extract";
import {
  searchStockxProducts,
  fetchStockxProductByIdOrSlugRaw,
  extractVariantGtin,
  kickdbVariantMatchesGtin,
} from "@/galaxus/kickdb/client";
import { importStxProductByInput } from "@/galaxus/stx/importProduct";
import { isPartnerCatalogSupplierVariantId, STX_SUPPLIER_VARIANT_WHERE } from "@/galaxus/supplier/supplierKeyGuards";
import {
  createProductFullFlow,
  resolveProductIdentifier,
} from "@/shopify/restock/createProductFullFlow";
import {
  activateInventoryAtLocation,
  adjustInventoryAtLocation,
  findShopifyVariantByGtin,
  getShopifyVariantDetail,
  listShopifyVariantsByGtinDetailed,
  resolveBussignyLocationId,
  restockShopifyVariantByGtin,
  setVariantBarcode,
  type RestockShopifyResult,
  type ShopifyVariantDetail,
} from "@/shopify/restock/shopifyRestockInventory";
import { assignGtinToVariantExclusive } from "@/shopify/restock/gtinResolution";
import { resolveKickdbSlugForGtin } from "@/shopify/restock/resolveKickdbSlugForGtin";
import { ensureManualSizeVariant, isManualPriceRequiredError } from "@/shopify/restock/createManualVariant";
import {
  createSimpleCatalogProduct,
  loadSimpleCatalogSourceByGtin,
} from "@/shopify/restock/createSimpleCatalogProduct";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { prisma } from "@/app/lib/prisma";
import { releasePhysicalLiquidationLocksBeforeDetach } from "@/shopify/inventory/staleLiquidationLocks";
import { isManualOnlyGtin } from "@/shopify/inventory/manualOnlyGtins";
import { convergeVariant } from "@/shopify/inventory/convergence";
import { isPhysicalWarehouseLocation } from "@/shopify/inventory/locationConfig";
import { cleanGtin, gtinCandidates, gtinEquals } from "@/shopify/restock/gtinNormalize";
import {
  findExistingShopifyProductForCatalogIdentifier,
  formatSizeEuLabel,
  isValidEuSizeForCreate,
  sanitizeEuSizeForCreate,
  parseSizeToNumber,
  pickVariantBySize,
  sizeTitlesMatch,
  type ShopifyVariantChoice,
} from "@/shopify/restock/shopifyExistingProduct";

/** After a real (non-dry-run) physical restock: lock liquidation state immediately. */
async function runPostRestockConvergence(
  gtin: string,
  dryRun: boolean | undefined,
  warnings: string[],
  locationId?: string | null
): Promise<void> {
  if (dryRun || isManualOnlyGtin(gtin)) return;
  const postPhysicalRestock = isPhysicalWarehouseLocation(locationId);
  try {
    // Mirror may lag — convergeVariant reads ShopifyVariantLocationStock.
    // Force a single-GTIN convergence; if mirror still 0, next cron retries.
    const conv = await convergeVariant(gtin, { postPhysicalRestock });
    if (conv.changed) {
      warnings.push(`Convergence: ${conv.changes.join("; ")}`);
    } else if (conv.warnings.length) {
      warnings.push(...conv.warnings.map((w) => `Convergence: ${w}`));
    }
  } catch (err: any) {
    warnings.push(`Convergence post-restock failed: ${err?.message ?? err}`);
  }
}

/**
 * Fire-and-forget wrapper for post-restock convergence.
 * Does NOT block the scan response — convergence cron will catch any miss.
 * Saves ~200-400ms per scan vs awaiting inline.
 */
function fireConvergenceBackground(
  gtin: string,
  dryRun: boolean | undefined,
  locationId?: string | null
): void {
  if (dryRun || isManualOnlyGtin(gtin)) return;
  const bg: string[] = [];
  runPostRestockConvergence(gtin, dryRun, bg, locationId).catch((err) => {
    console.error("[RESTOCK][CONVERGENCE][BG] failed", gtin, err?.message ?? err);
  });
}

/**
 * Shape A (GTIN already on Shopify) used to skip DB import — then marketplace
 * had no STX row to merge physical qty into, and convergence could not lock
 * liquidation. Ensure an stx_ SupplierVariant exists when KickDB has a slug.
 */
export type EnsureStxResult = {
  ok: boolean;
  importedVariantsCount?: number;
  errors?: string[];
  /** true → GTIN has no StockX equivalent (NER-only, no KickDB slug, or STX import failed). Operator must set price manually. */
  stxUnavailable?: boolean;
  /** Human reason for the operator UI. */
  stxUnavailableReason?: "kickdb_slug_missing" | "stx_import_failed" | "ner_only";
};

async function ensureStxSupplierForGtin(
  gtin: string,
  dryRun: boolean | undefined,
  warnings: string[],
  options?: {
    /** Known KickDB slug (skips GTIN->slug resolution). */
    slug?: string | null;
    /** EU size of the physical pair — stamps the scanned GTIN onto the matching KickDB size when KickDB lacks barcodes. */
    sizeEu?: string | null;
  }
): Promise<EnsureStxResult> {
  if (dryRun || isManualOnlyGtin(gtin)) {
    return { ok: true, importedVariantsCount: 0 };
  }
  try {
    // Use gtinCandidates (all padding variants) so that a SupplierVariant stored
    // with a different zero-padding form (e.g. GTIN-14 vs EAN-13) is still found.
    // IMPORTANT: for EAN-13 starting with non-zero digits (e.g. Adidas '4065…'
    // EU barcodes) gtinCandidates does NOT produce a 12-digit form — that would
    // be an unrelated number.  It only adds the zero-padded GTIN-14 sibling.
    const gtinCands = gtinCandidates(gtin);
    const existing = await prisma.supplierVariant.findFirst({
      where: { gtin: { in: gtinCands }, ...STX_SUPPLIER_VARIANT_WHERE },
      select: { id: true },
    });
    if (existing) return { ok: true, importedVariantsCount: 0 };

    // Detect NER-only GTIN before hitting KickDB.
    const nerOnly = await prisma.supplierVariant.findFirst({
      where: { gtin: { in: gtinCands } },
      select: { supplierVariantId: true },
    });

    const slug =
      String(options?.slug ?? "").trim() || (await resolveKickdbSlugForGtin(gtin));
    if (!slug) {
      const reason: EnsureStxResult["stxUnavailableReason"] =
        nerOnly && isPartnerCatalogSupplierVariantId(nerOnly.supplierVariantId)
          ? "ner_only"
          : "kickdb_slug_missing";
      warnings.push(`STX indisponible (${reason}) pour ${gtin} — prix manuel requis`);
      return {
        ok: false,
        errors: [reason],
        stxUnavailable: true,
        stxUnavailableReason: reason,
      };
    }

    const imported = await importStxProductByInput(slug, {
      forceImport: true,
      targetGtin: gtin,
      attachGtin: gtin,
      attachSizeEu: options?.sizeEu ?? null,
      // Physical scan wins over KickDB's stale/placeholder per-size UPCs.
      // Without this, convergence sees no stx_ row for the scanned GTIN,
      // reads price_locked=true, and reverts liquidation to full price.
      overwriteGtinOnAttach: true,
    });

    // bulkUpdateSupplierVariants never overwrites gtin on existing rows, so
    // stale stx_ rows can keep an out-of-date GTIN even after import parses a
    // corrected KickDB payload. When our scanned GTIN is now attached to a
    // KickDBVariant under this slug/size, sync it onto the matching stx_ row
    // so convergence has a real manualLock target for the physical pair.
    try {
      const existsAfterImport = await prisma.supplierVariant.findFirst({
        where: { gtin, ...STX_SUPPLIER_VARIANT_WHERE },
        select: { id: true },
      });
      if (!existsAfterImport) {
        const kv = await prisma.kickDBVariant.findFirst({
          where: {
            product: { urlKey: slug },
            OR: [
              { gtin },
              ...(options?.sizeEu ? [{ sizeEu: options.sizeEu }] : []),
            ],
          },
          select: { kickdbVariantId: true, gtin: true, sizeEu: true },
          orderBy: { updatedAt: "desc" },
        });
        if (kv?.kickdbVariantId) {
          const targetSvId = `stx_${kv.kickdbVariantId}`;
          const targetRow = await prisma.supplierVariant.findUnique({
            where: { supplierVariantId: targetSvId },
            select: { id: true, gtin: true, providerKey: true },
          });
          if (targetRow) {
            const { buildProviderKey } = await import("@/galaxus/supplier/providerKey");
            const newProviderKey = buildProviderKey(gtin, targetSvId);
            if (newProviderKey) {
              const detachWhere = {
                providerKey: newProviderKey,
                gtin,
                NOT: { supplierVariantId: targetSvId },
              };
              await releasePhysicalLiquidationLocksBeforeDetach(detachWhere);
              await prisma.supplierVariant.updateMany({
                where: detachWhere,
                data: { gtin: null, providerKey: null },
              });
            }
            await prisma.supplierVariant.update({
              where: { supplierVariantId: targetSvId },
              data: {
                gtin,
                providerKey: newProviderKey,
              },
            });
            warnings.push(
              `Sync gtin sur ${targetSvId} (EU ${kv.sizeEu ?? "?"}): ${targetRow.gtin ?? "null"} → ${gtin}`
            );
          }
        }
      }
    } catch (err: any) {
      warnings.push(`Sync gtin post-import échoué: ${err?.message ?? err}`);
    }

    if (!imported.ok || (imported.importedVariantsCount ?? 0) === 0) {
      warnings.push(
        `STX import échoué pour ${gtin} (${slug}): ${
          imported.errors?.join("; ") || "aucune variante StockX"
        } — prix manuel requis`
      );
      return {
        ok: false,
        importedVariantsCount: imported.importedVariantsCount ?? 0,
        errors: imported.errors,
        stxUnavailable: true,
        stxUnavailableReason: "stx_import_failed",
      };
    }
    warnings.push(`Import DB: ${imported.importedVariantsCount ?? 0} variantes STX (forceImport)`);
    return {
      ok: true,
      importedVariantsCount: imported.importedVariantsCount,
      errors: imported.errors,
    };
  } catch (err: any) {
    warnings.push(`Import DB erreur: ${err?.message ?? err}`);
    return {
      ok: false,
      errors: [err?.message ?? String(err)],
      stxUnavailable: true,
      stxUnavailableReason: "stx_import_failed",
    };
  }
}

/**
 * Case 3 orchestrator — physical stock scan (GTIN).
 *
 * Cascade (validated with user):
 *  1. GTIN -> Shopify barcode lookup. Hit = stock at Bussigny, done.
 *  2. Miss -> local data sources (KickDBVariant/ean, VariantMapping,
 *     SupplierVariant, AlternativeProduct, PartnerVariant). KickDB search does
 *     NOT index GTINs, so our own tables are the real GTIN->product map.
 *  3. Miss -> KickDB text search by GTIN (best-effort, almost always empty).
 *  4. Still nothing -> manual input (SKU/slug from the box, which is always printed).
 *     Creation via slug/SKU: Shopify (Python full pipeline) + DB
 *     (importStxProductByInput -> SupplierVariant for Galaxus/Decathlon export).
 *  5. Guard: after creation, if the scanned GTIN matches no created barcode,
 *     require explicit size confirmation before writing the barcode
 *     (lesson from the Ultraboost KickDB bad-data incident).
 */

export type ScanLookupResult =
  | {
      status: "on-shopify";
      gtin: string;
      variant: ShopifyVariantDetail;
      ambiguous: boolean;
      ambiguousMatches?: ShopifyVariantDetail[];
    }
  | {
      status: "resolved";
      gtin: string;
      /** Real KickDB URL key; null when no KickDB handle is known (only supplier SKU). */
      slug: string | null;
      title: string | null;
      brand: string | null;
      styleSku: string | null;
      image: string | null;
      /** true when a KickDB variant GTIN matches the scanned GTIN exactly */
      gtinConfirmed: boolean;
      matchedSizeEu: string | null;
      matchedSizeUs: string | null;
    }
  | {
      status: "shopify-exists-no-gtin";
      gtin: string;
      /** Real KickDB URL key; null when only a supplier SKU matched. */
      slug: string | null;
      title: string | null;
      brand: string | null;
      styleSku: string | null;
      image: string | null;
      productId: string;
      gtinConfirmed: boolean;
      matchedSizeEu: string | null;
      matchedSizeUs: string | null;
      suggestedVariantId: string | null;
      variantChoices: Array<{
        variantId: string;
        title: string | null;
        sku: string | null;
        barcode: string | null;
        price: string | null;
      }>;
      matchedVia: string;
    }
  | {
      status: "not-found";
      gtin: string;
      message: string;
    };

function pickStr(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

async function inspectKickdbSlugForGtin(
  slug: string,
  gtin: string
): Promise<{ gtinConfirmed: boolean; matchedSizeEu: string | null; matchedSizeUs: string | null }> {
  try {
    const { product } = await fetchStockxProductByIdOrSlugRaw(slug);
    const variants = Array.isArray((product as any)?.variants) ? (product as any).variants : [];
    for (const variant of variants) {
      if (!kickdbVariantMatchesGtin(variant, gtin)) continue;
      const { sizeEu, sizeUs } = pickPersistedKickdbSizes(variant);
      const euSize = sanitizeEuSizeForCreate(sizeEu);
      return {
        gtinConfirmed: true,
        matchedSizeEu: euSize,
        matchedSizeUs: pickStr(sizeUs, variant?.size_us, variant?.size),
      };
    }
  } catch {
    // Non-fatal: detail fetch failure just means we cannot confirm the GTIN.
  }
  return { gtinConfirmed: false, matchedSizeEu: null, matchedSizeUs: null };
}

/** All KickDB/StockX variants with GTIN + EU size (fallback picker). */
async function listKickdbGtinSizeOptions(slug: string, gtin: string) {
  try {
    const { product } = await fetchStockxProductByIdOrSlugRaw(slug);
    const variants = Array.isArray((product as any)?.variants) ? (product as any).variants : [];
    return variants
      .map((variant: any) => {
        const { sizeEu, sizeUs } = pickPersistedKickdbSizes(variant);
        const eu = sanitizeEuSizeForCreate(sizeEu);
        const vGtin = extractVariantGtin(variant);
        if (!eu && !vGtin) return null;
        return {
          sizeEu: eu,
          sizeUs: pickString(sizeUs),
          gtin: extractVariantGtin(variant),
          gtinMatch: kickdbVariantMatchesGtin(variant, gtin),
        };
      })
      .filter(Boolean) as Array<{
      sizeEu: string | null;
      sizeUs: string | null;
      gtin: string | null;
      gtinMatch: boolean;
    }>;
  } catch {
    return [];
  }
}

export type LocalGtinHit = {
  slug: string | null;
  styleSku: string | null;
  title: string | null;
  brand: string | null;
  image: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  source: string;
};

/**
 * Look up a GTIN across every local catalog source we own, in priority order:
 *  1. KickDBVariant (gtin OR ean) -> StockX slug (best identifier)
 *  2. VariantMapping -> linked KickDB slug, else linked supplier SKU
 *  3. SupplierVariant (gtin) -> supplier SKU (Galaxus/Decathlon export catalog)
 *  4. AlternativeProduct (gtin) -> partner externalKey
 *  5. PartnerVariant (gtin) -> partner externalSku
 * Read-only. Returns null if no source knows the GTIN.
 */
export async function resolveGtinFromLocalSources(gtin: string): Promise<LocalGtinHit | null> {
  const cands = gtinCandidates(gtin);
  if (!cands.length) return null;
  const p = prisma as any;

  // 1. KickDBVariant (gtin or ean) -> slug
  const kv = await p.kickDBVariant.findFirst({
    where: { OR: [{ gtin: { in: cands } }, { ean: { in: cands } }] },
    select: {
      sizeEu: true,
      sizeUs: true,
      product: { select: { urlKey: true, name: true, brand: true, styleId: true, imageUrl: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
  if (kv?.product?.urlKey || kv?.product?.styleId) {
    return {
      slug: pickStr(kv.product?.urlKey),
      styleSku: pickStr(kv.product?.styleId),
      title: pickStr(kv.product?.name),
      brand: pickStr(kv.product?.brand),
      image: pickStr(kv.product?.imageUrl),
      sizeEu: pickStr(kv.sizeEu),
      sizeUs: pickStr(kv.sizeUs),
      source: "kickdb-variant",
    };
  }

  // 2. VariantMapping -> kickdb slug, else supplier sku
  const vm = await p.variantMapping.findFirst({
    where: { gtin: { in: cands } },
    select: {
      kickdbVariant: {
        select: {
          sizeEu: true,
          sizeUs: true,
          product: { select: { urlKey: true, name: true, brand: true, styleId: true, imageUrl: true } },
        },
      },
      supplierVariant: {
        select: {
          supplierVariantId: true,
          supplierSku: true,
          supplierProductName: true,
          supplierBrand: true,
          sizeNormalized: true,
          sourceImageUrl: true,
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  });
  const vmKp = vm?.kickdbVariant?.product;
  if (vmKp?.urlKey) {
    return {
      slug: pickStr(vmKp.urlKey),
      styleSku: pickStr(vmKp.styleId),
      title: pickStr(vmKp.name),
      brand: pickStr(vmKp.brand),
      image: pickStr(vmKp.imageUrl),
      sizeEu: pickStr(vm.kickdbVariant?.sizeEu),
      sizeUs: pickStr(vm.kickdbVariant?.sizeUs),
      source: "variant-mapping-kickdb",
    };
  }
  if (vm?.supplierVariant?.supplierSku) {
    const sv = vm.supplierVariant;
    if (!isPartnerCatalogSupplierVariantId(sv.supplierVariantId)) {
      return {
        slug: null,
        styleSku: pickStr(sv.supplierSku),
        title: pickStr(sv.supplierProductName),
        brand: pickStr(sv.supplierBrand),
        image: pickStr(sv.sourceImageUrl),
        sizeEu: pickStr(sv.sizeNormalized),
        sizeUs: null,
        source: "variant-mapping-supplier",
      };
    }
  }

  // 3. SupplierVariant direct — STX catalog only (never NER partner rows)
  const sv = await p.supplierVariant.findFirst({
    where: { gtin: { in: cands }, ...STX_SUPPLIER_VARIANT_WHERE },
    select: {
      supplierSku: true,
      supplierProductName: true,
      supplierBrand: true,
      sizeNormalized: true,
      sourceImageUrl: true,
    },
    orderBy: { updatedAt: "desc" },
  });
  if (sv?.supplierSku) {
    return {
      slug: null,
      styleSku: pickStr(sv.supplierSku),
      title: pickStr(sv.supplierProductName),
      brand: pickStr(sv.supplierBrand),
      image: pickStr(sv.sourceImageUrl),
      sizeEu: pickStr(sv.sizeNormalized),
      sizeUs: null,
      source: "supplier-variant-stx",
    };
  }

  // 4. AlternativeProduct (partner catalog)
  const ap = await p.alternativeProduct.findFirst({
    where: { gtin: { in: cands } },
    select: { externalKey: true, title: true, brand: true, size: true, mainImageUrl: true },
    orderBy: { updatedAt: "desc" },
  });
  if (ap) {
    return {
      slug: null,
      styleSku: pickStr(ap.externalKey),
      title: pickStr(ap.title),
      brand: pickStr(ap.brand),
      image: pickStr(ap.mainImageUrl),
      sizeEu: pickStr(ap.size),
      sizeUs: null,
      source: "alternative-product",
    };
  }

  // 5. PartnerVariant
  const pv = await p.partnerVariant.findFirst({
    where: { gtin: { in: cands } },
    select: { externalSku: true, productName: true, brand: true, sizeRaw: true },
    orderBy: { updatedAt: "desc" },
  });
  if (pv?.externalSku) {
    return {
      slug: null,
      styleSku: pickStr(pv.externalSku),
      title: pickStr(pv.productName),
      brand: pickStr(pv.brand),
      image: null,
      sizeEu: pickStr(pv.sizeRaw),
      sizeUs: null,
      source: "partner-variant",
    };
  }

  return null;
}

type CatalogHit = {
  /**
   * Real KickDB URL key (e.g. "on-cloudrunner-2").
   * null when only a supplier/model SKU is known — never use a bare SKU as a KickDB handle.
   */
  slug: string | null;
  title: string | null;
  brand: string | null;
  styleSku: string | null;
  image: string | null;
  gtinConfirmed: boolean;
  matchedSizeEu: string | null;
  matchedSizeUs: string | null;
};

/**
 * Returns true when the string looks like a real KickDB product handle
 * (lowercase, hyphen-separated words, e.g. "on-cloudrunner-2").
 *
 * Returns false for raw supplier/model SKUs like "3WF10383879", "HQ2157-110",
 * "FZ5765" — these must NOT be used as KickDB slugs because:
 *   1. `inspectKickdbSlugForGtin` might spuriously confirm a GTIN via a
 *      style-SKU lookup and set gtinConfirmed=true for the wrong reason.
 *   2. `createProductFullFlow` / `syncFullCatalogAndResolveVariant` would
 *      create a junk Shopify product with a handle like "3wf10383879".
 */
function isRealKickdbHandle(slug: string | null | undefined): boolean {
  if (!slug) return false;
  const s = slug.trim();
  // Real handles are lowercase and contain at least one hyphen-separated word
  // with 3+ letters (e.g. "on-cloudrunner-2", "air-jordan-1-retro").
  // SKUs are all-caps or start with a digit, and contain no meaningful words.
  return /^[a-z]/.test(s) && /[a-z]{3,}/.test(s) && s.includes("-");
}

function mapVariantChoices(
  variants: Awaited<ReturnType<typeof listProductVariants>>
): ShopifyVariantChoice[] {
  return variants.map((v) => ({
    variantId: v.variantId,
    title: v.title,
    sku: v.sku,
    barcode: v.barcode,
    price: v.price,
    inventoryItemId: v.inventoryItemId,
  }));
}

function toPublicVariantChoices(variants: ShopifyVariantChoice[]) {
  return variants.map((v) => ({
    variantId: v.variantId,
    title: v.title,
    sku: v.sku,
    barcode: v.barcode,
    price: v.price,
  }));
}

async function resolveMatchedSizesForGtin(input: {
  gtin: string;
  slug: string | null;
  matchedSizeEu?: string | null;
  matchedSizeUs?: string | null;
  gtinConfirmed?: boolean;
}): Promise<{
  matchedSizeEu: string | null;
  matchedSizeUs: string | null;
  gtinConfirmed: boolean;
}> {
  let matchedSizeEu = input.matchedSizeEu ?? null;
  let matchedSizeUs = input.matchedSizeUs ?? null;
  let gtinConfirmed = input.gtinConfirmed ?? false;

  // 1. Local KickDBVariant row — GTIN known even when sizeEu not backfilled yet.
  try {
    const local = await resolveGtinFromLocalSources(input.gtin);
    if (local?.source === "kickdb-variant") {
      gtinConfirmed = true;
      const localEu = sanitizeEuSizeForCreate(local.sizeEu);
      if (localEu) {
        matchedSizeEu = matchedSizeEu ?? localEu;
        matchedSizeUs = matchedSizeUs ?? local.sizeUs;
      }
    }
  } catch {
    // Non-fatal.
  }

  // 2. Live KickDB — fill size when DB row has GTIN but sizeEu null (common gap).
  if (input.slug && !matchedSizeEu) {
    const confirm = await inspectKickdbSlugForGtin(input.slug, input.gtin);
    matchedSizeEu = matchedSizeEu ?? confirm.matchedSizeEu;
    matchedSizeUs = matchedSizeUs ?? confirm.matchedSizeUs;
    if (confirm.gtinConfirmed) gtinConfirmed = true;
  }

  // 3. Other local sources (supplier, partner, …).
  if (!matchedSizeEu || !matchedSizeUs) {
    try {
      const local = await resolveGtinFromLocalSources(input.gtin);
      if (local && local.source !== "kickdb-variant") {
        matchedSizeEu = matchedSizeEu ?? sanitizeEuSizeForCreate(local.sizeEu);
        matchedSizeUs = matchedSizeUs ?? local.sizeUs;
      }
    } catch {
      // Non-fatal — KickDB API / DB lookup optional.
    }
  }

  if (matchedSizeEu && !isValidEuSizeForCreate(matchedSizeEu)) {
    matchedSizeEu = null;
  }

  return { matchedSizeEu, matchedSizeUs, gtinConfirmed };
}

/**
 * Full main.py catalog (all StockX sizes) then pick scanned EU size.
 * Falls back to single manual variant only if sync + pick both miss.
 */
async function syncFullCatalogAndResolveVariant(input: {
  gtin: string;
  slug: string | null;
  productId: string | null;
  sizeEu: string;
  sizeUs?: string | null;
  dryRun?: boolean;
  manualSellPrice?: number | null;
  manualCompareAtPrice?: number | null;
}): Promise<{
  productId: string;
  variantId: string;
  variantCreated: boolean;
  catalogSynced: boolean;
}> {
  let productId = String(input.productId ?? "").trim() || null;
  let catalogSynced = false;
  const slug = String(input.slug ?? "").trim();

  if (slug && !(input.dryRun ?? false)) {
    const sync = await createProductFullFlow(slug, { physicalGtin: input.gtin });
    if (sync.ok && sync.productId) {
      productId = sync.productId;
      catalogSynced = true;
    } else if (!productId) {
      throw new Error(`Sync catalogue Shopify échouée: ${sync.error ?? "inconnue"}`);
    }
  }

  if (!productId) {
    throw new Error("ProductId Shopify manquant — rescanner ou fournir un slug");
  }

  const variants = mapVariantChoices(await listProductVariants(productId));
  const picked = pickVariantBySize(variants, input.sizeEu, input.sizeUs ?? null);
  if (picked) {
    return {
      productId,
      variantId: picked.variantId,
      variantCreated: false,
      catalogSynced,
    };
  }

  const ensured = await ensureManualSizeVariant({
    productId,
    sizeTitle: input.sizeEu,
    gtin: input.gtin,
    dryRun: input.dryRun ?? false,
    manualSellPrice: input.manualSellPrice,
    manualCompareAtPrice: input.manualCompareAtPrice,
  });
  return {
    productId,
    variantId: ensured.variantId,
    variantCreated: ensured.created,
    catalogSynced,
  };
}

/** KickDB/local GTIN→size known: restock existing variant or create missing size — no UI. */
async function tryKickdbAutoRestock(input: {
  gtin: string;
  slug: string | null;
  productId: string;
  matchedSizeEu: string | null;
  matchedSizeUs: string | null;
  gtinConfirmed: boolean;
  quantity: number;
  locationId: string | null;
  dryRun?: boolean;
  warnings: string[];
  created?: boolean;
  salePrice?: number | null;
  compareAtPrice?: number | null;
}): Promise<ApplyScanResult | null> {
  if (!input.gtinConfirmed || !isValidEuSizeForCreate(input.matchedSizeEu)) return null;

  const variants = mapVariantChoices(await listProductVariants(input.productId));
  const suggested = pickVariantBySize(variants, input.matchedSizeEu, input.matchedSizeUs);

  let variantId: string;
  let variantCreated = input.created ?? false;

  try {
    if (suggested) {
      variantId = suggested.variantId;
    } else if (input.slug) {
      const resolved = await syncFullCatalogAndResolveVariant({
        gtin: input.gtin,
        slug: input.slug,
        productId: input.productId,
        sizeEu: input.matchedSizeEu!,
        sizeUs: input.matchedSizeUs,
        dryRun: input.dryRun,
        manualSellPrice: input.salePrice,
        manualCompareAtPrice: input.compareAtPrice,
      });
      variantId = resolved.variantId;
      if (resolved.catalogSynced) {
        input.warnings.push("Catalogue Shopify synchronisé (main.py — toutes tailles StockX)");
      }
      if (resolved.variantCreated) {
        variantCreated = true;
        input.warnings.push(
          `Variante EU ${formatSizeEuLabel(input.matchedSizeEu)} créée après sync (KickDB GTIN confirmé)`
        );
      }
    } else {
      const ensured = await ensureManualSizeVariant({
        productId: input.productId,
        sizeTitle: input.matchedSizeEu!,
        gtin: input.gtin,
        dryRun: input.dryRun ?? false,
        manualSellPrice: input.salePrice,
        manualCompareAtPrice: input.compareAtPrice,
      });
      variantId = ensured.variantId;
      if (ensured.created) {
        variantCreated = true;
        input.warnings.push(
          `Variante EU ${formatSizeEuLabel(input.matchedSizeEu)} créée (KickDB GTIN confirmé)`
        );
      }
    }
  } catch (err) {
    if (isManualPriceRequiredError(err)) {
      return buildManualPriceRequiredResult({
        gtin: input.gtin,
        slug: input.slug,
        productId: input.productId,
        matchedSizeEu: input.matchedSizeEu!,
        gtinConfirmed: input.gtinConfirmed,
        warnings: input.warnings,
      });
    }
    throw err;
  }

  if (input.dryRun) {
    return {
      ok: true,
      status: "restocked",
      gtin: input.gtin,
      slug: input.slug,
      shopify: { created: variantCreated, productId: input.productId },
      warnings: input.warnings,
    };
  }

  const resolution = await assignGtinToVariantExclusive({
    gtin: input.gtin,
    chosenVariantId: variantId,
  });
  input.warnings.push(...resolution.warnings);

  // Ensure the DB mirror BEFORE the stock write so the liquidation pricing
  // inside restockShopifyVariantByGtin sees a fresh stx_ row (DB lock target).
  const db = await ensureStxSupplierForGtin(input.gtin, input.dryRun, input.warnings, {
    slug: input.slug,
    sizeEu: input.matchedSizeEu ?? null,
  });

  const restock = await restockShopifyVariantByGtin({
    gtin: input.gtin,
    quantity: input.quantity,
    salePrice: input.salePrice ?? null,
    compareAtPrice: input.compareAtPrice ?? null,
    dryRun: false,
    locationId: input.locationId ?? null,
    variantId,
    requireExplicitLocation: true,
  });
  if (!restock.found) {
    return {
      ok: false,
      status: "error",
      gtin: input.gtin,
      slug: input.slug,
      error: restock.warnings.join("; ") || "Restock auto KickDB échoué",
      warnings: [...input.warnings, ...restock.warnings],
    };
  }

  fireConvergenceBackground(input.gtin, input.dryRun, input.locationId);
  return {
    ok: true,
    status: "restocked",
    gtin: input.gtin,
    slug: input.slug,
    shopify: {
      created: variantCreated,
      productId: input.productId,
      restock,
    },
    db,
    warnings: [...input.warnings, ...restock.warnings],
  };
}

async function buildManualPriceRequiredResult(input: {
  gtin: string;
  slug: string | null;
  productId: string;
  matchedSizeEu: string;
  gtinConfirmed?: boolean;
  warnings: string[];
}): Promise<ApplyScanResult> {
  return {
    ok: false,
    status: "manual-price-required",
    gtin: input.gtin,
    slug: input.slug,
    shopify: { created: false, productId: input.productId },
    matchedSizeEu: input.matchedSizeEu,
    gtinConfirmed: input.gtinConfirmed ?? true,
    warnings: [
      ...input.warnings,
      `KickDB confirme EU ${formatSizeEuLabel(input.matchedSizeEu)} — aucun ask StockX, saisir le prix de vente`,
    ],
  };
}

async function buildSizeConfirmationResult(input: {
  gtin: string;
  slug: string | null;
  productId: string;
  created: boolean;
  variants: ShopifyVariantChoice[];
  matchedSizeEu: string | null;
  matchedSizeUs: string | null;
  gtinConfirmed: boolean;
  warnings: string[];
  db?: ApplyScanResult["db"];
}): Promise<ApplyScanResult> {
  const suggested = pickVariantBySize(input.variants, input.matchedSizeEu, input.matchedSizeUs);
  const kickdbSizeOptions = input.slug
    ? (await listKickdbGtinSizeOptions(input.slug, input.gtin)).filter((o) => o.sizeEu)
    : [];
  return {
    ok: false,
    status: "size-confirmation-required",
    gtin: input.gtin,
    slug: input.slug,
    shopify: { created: input.created, productId: input.productId },
    db: input.db,
    variantChoices: toPublicVariantChoices(input.variants),
    matchedSizeEu: input.matchedSizeEu,
    matchedSizeUs: input.matchedSizeUs,
    suggestedVariantId: suggested?.variantId ?? null,
    gtinConfirmed: input.gtinConfirmed,
    kickdbSizeOptions: kickdbSizeOptions.length ? kickdbSizeOptions : undefined,
    warnings: input.warnings,
  };
}

/**
 * KickDB/local hit but GTIN missing on Shopify barcode — check if the product
 * already exists (style SKU / slug) before offering full create (duplicate risk).
 *
 * IMPORTANT: catalog.slug must be a real KickDB URL key (e.g. "on-cloudrunner-2").
 * When only a supplier SKU is known (catalog.slug = null), we skip the live KickDB
 * GTIN-confirmation step — inspectKickdbSlugForGtin must NOT be called with a bare
 * supplier/model SKU (e.g. "3WF10383879"), because KickDB may resolve that SKU and
 * spuriously set gtinConfirmed=true, leading to a false auto-restock.
 */
async function finalizeCatalogLookup(
  gtin: string,
  catalog: CatalogHit
): Promise<ScanLookupResult> {
  // Only pass a real KickDB handle to resolveMatchedSizesForGtin.
  // Bare supplier SKUs must NOT be used as slugs here.
  const realSlug = isRealKickdbHandle(catalog.slug) ? catalog.slug : null;

  const resolved = await resolveMatchedSizesForGtin({
    gtin,
    slug: realSlug,
    matchedSizeEu: catalog.matchedSizeEu,
    matchedSizeUs: catalog.matchedSizeUs,
    gtinConfirmed: catalog.gtinConfirmed,
  });

  const existing = await findExistingShopifyProductForCatalogIdentifier({
    slug: realSlug,
    styleSku: catalog.styleSku,
  });
  if (!existing) {
    // When slug is null (only a supplier SKU known), signal not-found so the
    // operator must supply a real StockX slug — do not send a bare SKU to the
    // create pipeline (risk of junk Shopify product creation).
    if (!realSlug) {
      return {
        status: "not-found",
        gtin,
        message: `GTIN trouvé en DB (${catalog.styleSku ? `SKU: ${catalog.styleSku}` : "source fournisseur"}) mais sans slug KickDB — entrer le slug StockX ou le SKU boîte pour créer`,
      };
    }
    return {
      status: "resolved",
      gtin,
      slug: realSlug,
      title: catalog.title,
      brand: catalog.brand,
      styleSku: catalog.styleSku,
      image: catalog.image,
      gtinConfirmed: resolved.gtinConfirmed,
      matchedSizeEu: resolved.matchedSizeEu,
      matchedSizeUs: resolved.matchedSizeUs,
    };
  }

  const variants = mapVariantChoices(await listProductVariants(existing.productId));
  const suggested = pickVariantBySize(
    variants,
    resolved.matchedSizeEu,
    resolved.matchedSizeUs
  );

  return {
    status: "shopify-exists-no-gtin",
    gtin,
    slug: realSlug,
    title: catalog.title,
    brand: catalog.brand,
    styleSku: catalog.styleSku,
    image: catalog.image,
    productId: existing.productId,
    gtinConfirmed: resolved.gtinConfirmed,
    matchedSizeEu: resolved.matchedSizeEu,
    matchedSizeUs: resolved.matchedSizeUs,
    suggestedVariantId: suggested?.variantId ?? null,
    variantChoices: variants.map((v) => ({
      variantId: v.variantId,
      title: v.title,
      sku: v.sku,
      barcode: v.barcode,
      price: v.price,
    })),
    matchedVia: existing.matchedVia,
  };
}

async function requireSizeConfirmationForExistingProduct(input: {
  gtin: string;
  slug: string | null;
  styleSku?: string | null;
  identifier?: string | null;
  matchedSizeEu?: string | null;
  matchedSizeUs?: string | null;
  gtinConfirmed?: boolean;
  quantity?: number;
  locationId?: string | null;
  dryRun?: boolean;
  salePrice?: number | null;
  compareAtPrice?: number | null;
  warnings?: string[];
}): Promise<ApplyScanResult | null> {
  const existing = await findExistingShopifyProductForCatalogIdentifier({
    slug: input.slug,
    styleSku: input.styleSku ?? input.identifier ?? null,
  });
  if (!existing) return null;

  const warnings = input.warnings ?? [];
  const variants = mapVariantChoices(await listProductVariants(existing.productId));
  const { matchedSizeEu, matchedSizeUs, gtinConfirmed } = await resolveMatchedSizesForGtin({
    gtin: input.gtin,
    slug: input.slug,
    matchedSizeEu: input.matchedSizeEu,
    matchedSizeUs: input.matchedSizeUs,
    gtinConfirmed: input.gtinConfirmed,
  });

  // Guard: only auto-restock when we have a confirmed GTIN AND a real KickDB handle.
  // A bare supplier/model SKU (e.g. "3WF10383879") must NOT be used as a KickDB slug
  // in the auto-restock path — it may have caused a false GTIN confirmation above and
  // would trigger junk product creation or a false success without writing SVLS/stock.
  const slugIsRealHandle = isRealKickdbHandle(input.slug);
  if (input.quantity != null && gtinConfirmed && isValidEuSizeForCreate(matchedSizeEu) && slugIsRealHandle) {
    const auto = await tryKickdbAutoRestock({
      gtin: input.gtin,
      slug: input.slug,
      productId: existing.productId,
      matchedSizeEu,
      matchedSizeUs,
      gtinConfirmed,
      quantity: input.quantity,
      locationId: input.locationId ?? null,
      dryRun: input.dryRun,
      salePrice: input.salePrice ?? null,
      compareAtPrice: input.compareAtPrice ?? null,
      warnings,
      created: false,
    });
    if (auto?.ok) return auto;
    if (auto && !auto.ok) return auto;
  }

  return await buildSizeConfirmationResult({
    gtin: input.gtin,
    slug: input.slug,
    productId: existing.productId,
    created: false,
    variants,
    matchedSizeEu,
    matchedSizeUs,
    gtinConfirmed,
    warnings: [
      ...warnings,
      gtinConfirmed && matchedSizeEu
        ? `Auto KickDB EU ${formatSizeEuLabel(matchedSizeEu)} échoué — choisir la taille manuellement`
        : `Produit déjà sur Shopify (${existing.matchedVia}) — GTIN absent, choisir la taille${
            matchedSizeEu ? ` (KickDB: EU ${formatSizeEuLabel(matchedSizeEu)})` : ""
          }`,
    ],
  });
}

/**
 * Step 1+2 of the cascade: where is this GTIN?
 * Read-only — never writes anywhere.
 */
export async function lookupScan(rawGtin: string): Promise<ScanLookupResult> {
  const gtin = cleanGtin(rawGtin);
  if (!gtin) {
    return { status: "not-found", gtin: rawGtin, message: "GTIN vide ou invalide" };
  }

  // 1. Shopify direct (barcode). Zero-padding tolerant (UPC-A vs EAN-13 on Shopify).
  const shopifyHit = await findShopifyVariantByGtin(gtin);
  if (shopifyHit.match) {
    const ambiguousMatches = shopifyHit.ambiguous
      ? await listShopifyVariantsByGtinDetailed(gtin)
      : undefined;
    return {
      status: "on-shopify",
      gtin,
      variant: shopifyHit.match,
      ambiguous: shopifyHit.ambiguous,
      ambiguousMatches,
    };
  }

  // 2. Local data sources (reliable): a prior import stored this GTIN somewhere.
  // KickDB's own search does NOT index GTINs, so our own tables are the real
  // GTIN -> product map. Check every catalog source before asking for manual input.
  try {
    const local = await resolveGtinFromLocalSources(gtin);
    if (local && (local.slug || local.styleSku)) {
      console.log("[RESTOCK][SCAN] GTIN resolved from local source", {
        gtin,
        source: local.source,
        slug: local.slug,
        styleSku: local.styleSku,
      });
      // IMPORTANT: use local.slug (real KickDB URL key) only — never fall back to
      // local.styleSku as a slug. A supplier/model SKU like "3WF10383879" is NOT a
      // KickDB product handle. Passing it as slug causes inspectKickdbSlugForGtin to
      // spuriously confirm the GTIN (KickDB resolves many style SKUs), which then
      // triggers the UI's auto-restock with a junk identifier (false-success bug).
      return finalizeCatalogLookup(gtin, {
        slug: local.slug ?? null,
        title: local.title,
        brand: local.brand,
        styleSku: local.styleSku,
        image: local.image,
        gtinConfirmed: local.source === "kickdb-variant",
        matchedSizeEu: sanitizeEuSizeForCreate(local.sizeEu),
        matchedSizeUs: local.sizeUs,
      });
    }
  } catch (error) {
    console.error("[RESTOCK][SCAN] Local GTIN lookup failed", {
      gtin,
      error: error instanceof Error ? error.message : error,
    });
  }

  // 3. KickDB search by GTIN (best-effort; KickDB does not index GTINs today,
  // so this almost always misses — kept in case the API adds it later).
  try {
    const search = await searchStockxProducts(gtin);
    const hit = (search?.data ?? [])[0];
    const slug = pickStr((hit as any)?.slug, (hit as any)?.url_key, (hit as any)?.urlKey);
    if (hit && slug) {
      const confirm = await inspectKickdbSlugForGtin(slug, gtin);
      return finalizeCatalogLookup(gtin, {
        slug,
        title: pickStr((hit as any)?.title, (hit as any)?.name),
        brand: pickStr((hit as any)?.brand),
        styleSku: pickStr((hit as any)?.sku, (hit as any)?.style_id),
        image: pickStr((hit as any)?.image, (hit as any)?.image_url),
        gtinConfirmed: confirm.gtinConfirmed,
        matchedSizeEu: confirm.matchedSizeEu,
        matchedSizeUs: confirm.matchedSizeUs,
      });
    }
  } catch (error) {
    console.error("[RESTOCK][SCAN] KickDB GTIN search failed", {
      gtin,
      error: error instanceof Error ? error.message : error,
    });
  }

  // 3.5. Live StockX fallback via any SupplierVariant (including NER partner rows).
  //
  // When the GTIN exists in a partner catalog (NER, REI, Golden Sneakers, …) but
  // has no StockX DB row yet, we have a supplier SKU we can pivot on.
  //
  // Strategy:
  //   a) Find any SupplierVariant with this GTIN (NER included).
  //   b) Build 1–2 search terms from the supplierSku (style+colour, style-only).
  //   c) For each term: call searchStockxProducts → check the top results.
  //   d) For each candidate slug: call inspectKickdbSlugForGtin to verify the
  //      scanned GTIN matches a real KickDB variant barcode.
  //   e) First confirmed hit → finalizeCatalogLookup (same as step 2 success).
  //
  // This handles e.g. EAN-13 Adidas/Nike products whose UPC differs from the EAN,
  // so a text search on the raw GTIN returns nothing.
  try {
    const anyVariant = await (prisma as any).supplierVariant.findFirst({
      where: { gtin: { in: gtinCandidates(gtin) } },
      select: {
        supplierSku: true,
        supplierProductName: true,
        supplierBrand: true,
        sourceImageUrl: true,
        sizeNormalized: true,
      },
      orderBy: { updatedAt: "desc" },
    });

    if (anyVariant?.supplierSku) {
      const rawSku = String(anyVariant.supplierSku).trim().toUpperCase();
      // Build search terms: "STYLE-COLOUR" (first two hyphen segments) and "STYLE".
      const parts = rawSku.split("-").filter(Boolean);
      const styleColour = parts.slice(0, 2).join("-"); // e.g. "HQ2157-110"
      const styleOnly = parts[0] ?? ""; // e.g. "HQ2157"
      const searchTerms = [...new Set([styleColour, styleOnly].filter(Boolean))];

      console.log("[RESTOCK][SCAN] Live StockX fallback via SupplierVariant SKU", {
        gtin,
        supplierSku: rawSku,
        searchTerms,
      });

      for (const term of searchTerms) {
        try {
          const liveSearch = await searchStockxProducts(term);
          const hits = (liveSearch?.data ?? []).slice(0, 6);
          for (const hit of hits) {
            const candidateSlug = pickStr(
              (hit as any)?.slug,
              (hit as any)?.url_key,
              (hit as any)?.urlKey
            );
            if (!candidateSlug) continue;
            const confirm = await inspectKickdbSlugForGtin(candidateSlug, gtin);
            if (confirm.gtinConfirmed) {
              console.log("[RESTOCK][SCAN] Live StockX fallback confirmed", {
                gtin,
                slug: candidateSlug,
                term,
              });
              return finalizeCatalogLookup(gtin, {
                slug: candidateSlug,
                title: pickStr((hit as any)?.title, (hit as any)?.name, anyVariant.supplierProductName),
                brand: pickStr((hit as any)?.brand, anyVariant.supplierBrand),
                styleSku: pickStr((hit as any)?.sku, (hit as any)?.style_id),
                image: pickStr((hit as any)?.image, (hit as any)?.image_url, anyVariant.sourceImageUrl),
                gtinConfirmed: true,
                matchedSizeEu: confirm.matchedSizeEu,
                matchedSizeUs: confirm.matchedSizeUs,
              });
            }
          }
        } catch (termErr: any) {
          console.warn("[RESTOCK][SCAN] Live StockX fallback search failed", {
            gtin,
            term,
            error: termErr?.message ?? termErr,
          });
        }
      }
    }
  } catch (error) {
    console.error("[RESTOCK][SCAN] Live StockX fallback lookup failed", {
      gtin,
      error: error instanceof Error ? error.message : error,
    });
  }

  // 3.9. ShopifyVariantLocationStock (SVLS) barcode fallback.
  //
  // After all catalog sources fail, check the local inventory mirror for a
  // historical GTIN→variant mapping. This catches physical products that were
  // previously restocked (barcode written on the variant during that session)
  // but are not yet indexed in KickDB or SupplierVariant — e.g., non-StockX
  // brands manually added to Shopify.
  //
  // SVLS.gtin is populated whenever restockShopifyVariantByGtin runs, so any
  // product that has been through the scan flow at least once is covered here.
  try {
    const cands = gtinCandidates(gtin);
    const svls = await prisma.shopifyVariantLocationStock.findFirst({
      where: { gtin: { in: cands } },
      select: { shopifyVariantId: true, sku: true },
      orderBy: { updatedAt: "desc" },
    });
    if (svls?.shopifyVariantId) {
      const detail = await getShopifyVariantDetail(svls.shopifyVariantId).catch(() => null);
      if (detail) {
        console.log("[RESTOCK][SCAN] SVLS barcode fallback hit", {
          gtin,
          shopifyVariantId: svls.shopifyVariantId,
          sku: svls.sku,
          barcodeOnVariant: detail.barcode,
        });
        return {
          status: "on-shopify",
          gtin,
          variant: detail,
          ambiguous: false,
        };
      }
    }
  } catch (error) {
    console.warn("[RESTOCK][SCAN] SVLS barcode fallback failed", {
      gtin,
      error: error instanceof Error ? error.message : error,
    });
  }

  // 4. Manual input required (box always has the style SKU printed on it)
  return {
    status: "not-found",
    gtin,
    message:
      "GTIN inconnu — entrer slug StockX ou SKU boîte",
  };
}

export type ApplyScanResult = {
  ok: boolean;
  status:
    | "restocked"
    | "size-confirmation-required"
    | "manual-price-required"
    | "gtin-confirmation-required"
    | "created-restocked"
    | "error";
  gtin: string;
  slug?: string | null;
  shopify?: {
    created: boolean;
    productId: string | null;
    restock?: RestockShopifyResult;
  };
  db?: {
    ok: boolean;
    importedVariantsCount?: number;
    errors?: string[];
    warnings?: string[];
    /** true → GTIN has no StockX equivalent; operator must set price manually, no auto-guess */
    stxUnavailable?: boolean;
    stxUnavailableReason?: "kickdb_slug_missing" | "stx_import_failed" | "ner_only";
  };
  /** For size-confirmation-required: created variants to choose from */
  variantChoices?: Array<{
    variantId: string;
    title: string | null;
    sku: string | null;
    barcode: string | null;
    price: string | null;
  }>;
  matchedSizeEu?: string | null;
  matchedSizeUs?: string | null;
  suggestedVariantId?: string | null;
  gtinConfirmed?: boolean;
  kickdbSizeOptions?: Array<{
    sizeEu: string | null;
    sizeUs: string | null;
    gtin: string | null;
    gtinMatch: boolean;
  }>;
  error?: string;
  warnings: string[];
};

async function listProductVariants(productId: string): Promise<
  Array<{
    variantId: string;
    title: string | null;
    sku: string | null;
    barcode: string | null;
    price: string | null;
    inventoryItemId: string | null;
  }>
> {
  const query = /* GraphQL */ `
    query RestockProductVariants($id: ID!) {
      product(id: $id) {
        variants(first: 50) {
          nodes {
            id
            title
            sku
            barcode
            price
            inventoryItem {
              id
            }
          }
        }
      }
    }
  `;
  const { data, errors } = await shopifyGraphQL<{
    product: {
      variants: {
        nodes: Array<{
          id: string;
          title: string | null;
          sku: string | null;
          barcode: string | null;
          price: string | null;
          inventoryItem: { id: string } | null;
        }>;
      };
    } | null;
  }>(query, { id: productId });
  if (errors?.length) {
    throw new Error(`Shopify product variants failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  return (data?.product?.variants?.nodes ?? []).map((node) => ({
    variantId: node.id,
    title: node.title,
    sku: node.sku,
    barcode: node.barcode,
    price: node.price,
    inventoryItemId: node.inventoryItem?.id ?? null,
  }));
}

/**
 * Full apply — used in three shapes:
 *  A. GTIN already on Shopify: `{ gtin, quantity }` -> direct restock.
 *  B. Resolved/manual identifier: `{ gtin, quantity, identifier }` ->
 *     GTIN already on Shopify? just bump Bussigny stock (+ DB export sync),
 *     NEVER recreate. Only when GTIN is absent: create Shopify (Python) +
 *     DB (STX import) -> restock by GTIN -> if barcode mismatch, variant guard.
 *  C. Size confirmed: `{ gtin, quantity, identifier, confirmVariantId }` ->
 *     write scanned GTIN as barcode on chosen variant -> stock at Bussigny.
 */
export async function applyScanRestock(input: {
  gtin: string;
  quantity: number;
  identifier?: string | null;
  confirmVariantId?: string | null;
  /** Operator-typed EU size — create variant if missing, then GTIN + restock. */
  confirmManualSizeEu?: string | null;
  confirmProductId?: string | null;
  /** @deprecated Prefer confirmManualSizeEu */
  ensureMissingSize?: boolean;
  salePrice?: number | null;
  compareAtPrice?: number | null;
  dryRun?: boolean;
  /** Preferred physical Shopify location id; validated against locationConfig. */
  locationId?: string | null;
}): Promise<ApplyScanResult> {
  const gtin = cleanGtin(input.gtin);
  const warnings: string[] = [];
  if (!gtin) {
    return { ok: false, status: "error", gtin: input.gtin, error: "GTIN vide", warnings };
  }

  // --- Shape D: operator types physical EU size → create variant if needed ---
  const manualSize = String(input.confirmManualSizeEu ?? "").trim();
  if (manualSize) {
    if (!isValidEuSizeForCreate(manualSize)) {
      return {
        ok: false,
        status: "error",
        gtin,
        error: `Taille EU invalide: "${manualSize}"`,
        warnings,
      };
    }

    let productId = String(input.confirmProductId ?? "").trim() || null;
    let slug: string | null = null;
    const identifier = String(input.identifier ?? "").trim();
    if (identifier) {
      try {
        const resolved = await resolveProductIdentifier(identifier);
        slug = resolved.slug ?? identifier;
      } catch {
        slug = identifier;
      }
    }
    if (!productId && identifier) {
      const existing = await findExistingShopifyProductForCatalogIdentifier({
        slug,
        styleSku: identifier,
      });
      productId = existing?.productId ?? null;
    }
    if (!productId && !slug) {
      return {
        ok: false,
        status: "error",
        gtin,
        error: "confirmProductId ou identifier (slug/SKU) requis",
        warnings,
      };
    }

    try {
      const resolved = await syncFullCatalogAndResolveVariant({
        gtin,
        slug,
        productId,
        sizeEu: manualSize,
        dryRun: input.dryRun ?? false,
        manualSellPrice: input.salePrice,
        manualCompareAtPrice: input.compareAtPrice,
      });
      productId = resolved.productId;
      if (resolved.catalogSynced) {
        warnings.push("Catalogue Shopify synchronisé (main.py — toutes tailles StockX)");
      }
      if (resolved.variantCreated) {
        warnings.push(`Variante EU ${manualSize} créée (absente après sync catalogue)`);
      }

      if (input.dryRun) {
        return {
          ok: true,
          status: "restocked",
          gtin,
          shopify: { created: resolved.variantCreated, productId },
          warnings,
        };
      }

      const resolution = await assignGtinToVariantExclusive({
        gtin,
        chosenVariantId: resolved.variantId,
      });
      warnings.push(...resolution.warnings);

      // DB mirror before the stock write: liquidation pricing needs the stx_ row.
      const db = await ensureStxSupplierForGtin(gtin, input.dryRun, warnings, {
        slug,
        sizeEu: manualSize,
      });

      const restock = await restockShopifyVariantByGtin({
        gtin,
        quantity: input.quantity,
        salePrice: input.salePrice ?? null,
        compareAtPrice: input.compareAtPrice ?? null,
        dryRun: false,
        locationId: input.locationId ?? null,
        variantId: resolved.variantId,
        requireExplicitLocation: true,
      });
      if (!restock.found) {
        return {
          ok: false,
          status: "error",
          gtin,
          error: restock.warnings.join("; ") || "Restock failed after catalog sync",
          warnings: [...warnings, ...restock.warnings],
        };
      }

      fireConvergenceBackground(gtin, input.dryRun, input.locationId);
      return {
        ok: true,
        status: "restocked",
        gtin,
        shopify: { created: resolved.variantCreated, productId, restock },
        db,
        warnings: [...warnings, ...restock.warnings],
      };
    } catch (error: any) {
      if (isManualPriceRequiredError(error)) {
        return buildManualPriceRequiredResult({
          gtin,
          slug,
          productId: productId ?? "",
          matchedSizeEu: manualSize,
          gtinConfirmed: true,
          warnings,
        });
      }
      return {
        ok: false,
        status: "error",
        gtin,
        error: error?.message ?? "Sync catalogue + restock échoué",
        warnings,
      };
    }
  }

  // --- Shape E: legacy sync via Python physical GTIN (KickDB) ---
  if (input.ensureMissingSize) {
    const identifier = String(input.identifier ?? "").trim();
    if (!identifier) {
      return {
        ok: false,
        status: "error",
        gtin,
        error: "ensureMissingSize nécessite identifier (slug/SKU)",
        warnings,
      };
    }

    let slug: string | null = null;
    try {
      const resolved = await resolveProductIdentifier(identifier);
      slug = resolved.slug ?? identifier;
    } catch {
      slug = identifier;
    }

    const sync = await createProductFullFlow(slug, { physicalGtin: gtin });
    if (!sync.ok || !sync.productId) {
      return {
        ok: false,
        status: "error",
        gtin,
        slug,
        error: `Sync Shopify échouée: ${sync.error ?? "inconnue"}`,
        warnings,
      };
    }

    const variants = mapVariantChoices(await listProductVariants(sync.productId));
    const { matchedSizeEu, matchedSizeUs, gtinConfirmed } = await resolveMatchedSizesForGtin({
      gtin,
      slug,
    });
    const suggested = pickVariantBySize(variants, matchedSizeEu, matchedSizeUs);

    if (suggested) {
      return applyScanRestock({
        ...input,
        ensureMissingSize: false,
        identifier,
        confirmVariantId: suggested.variantId,
      });
    }

    return await buildSizeConfirmationResult({
      gtin,
      slug,
      productId: sync.productId,
      created: sync.action === "create",
      variants,
      matchedSizeEu,
      matchedSizeUs,
      gtinConfirmed,
      warnings: [
        ...warnings,
        matchedSizeEu
          ? `Taille KickDB EU ${formatSizeEuLabel(matchedSizeEu)} toujours absente après sync — choisir manuellement ou revérifier le produit`
          : "Sync terminée mais taille scannée introuvable — choisir manuellement",
      ],
    });
  }

  // --- Shape C: variant confirmed (size after create OR GTIN disambiguation) ---
  if (input.confirmVariantId) {
    try {
      const resolution = await assignGtinToVariantExclusive({
        gtin,
        chosenVariantId: input.confirmVariantId,
      });
      warnings.push(...resolution.warnings);

      // DB mirror before the stock write so liquidation pricing has an stx_ row.
      const confirmedDetail = await getShopifyVariantDetail(input.confirmVariantId).catch(
        () => null
      );
      const db = await ensureStxSupplierForGtin(gtin, input.dryRun, warnings, {
        slug: confirmedDetail?.productHandle ?? null,
        sizeEu: confirmedDetail?.variantTitle ?? null,
      });

      const restock = await restockShopifyVariantByGtin({
        gtin,
        quantity: input.quantity,
        salePrice: input.salePrice ?? null,
        compareAtPrice: input.compareAtPrice ?? null,
        dryRun: input.dryRun ?? false,
        locationId: input.locationId ?? null,
        variantId: input.confirmVariantId,
        requireExplicitLocation: true,
      });
      if (!restock.found) {
        return {
          ok: false,
          status: "error",
          gtin,
          error: restock.warnings.join("; ") || "Restock failed after variant confirmation",
          warnings: [...warnings, ...restock.warnings],
        };
      }

      const productId = restock.variant?.productId ?? null;
      fireConvergenceBackground(gtin, input.dryRun, input.locationId);
      return {
        ok: true,
        status: "restocked",
        gtin,
        shopify: { created: false, productId, restock },
        db,
        warnings: [...warnings, ...restock.warnings],
      };
    } catch (error: any) {
      return {
        ok: false,
        status: "error",
        gtin,
        error: error?.message ?? "Confirmation variante échouée",
        warnings,
      };
    }
  }

  // --- Shape A: direct restock when GTIN already on Shopify ---
  if (!input.identifier) {
    const hit = await findShopifyVariantByGtin(gtin);
    if (hit.ambiguous) {
      const choices = await listShopifyVariantsByGtinDetailed(gtin);
      return {
        ok: false,
        status: "gtin-confirmation-required",
        gtin,
        variantChoices: choices.map((v) => ({
          variantId: v.variantId,
          title: v.productTitle,
          sku: v.sku,
          barcode: v.barcode,
          price: v.price != null ? v.price.toFixed(2) : null,
          compareAtPrice: v.compareAtPrice != null ? v.compareAtPrice.toFixed(2) : null,
          productHandle: v.productHandle,
        })),
        warnings: [
          `GTIN ${gtin} partagé par ${choices.length} variantes Shopify — choisir la bonne paire`,
        ],
      };
    }

    // DB mirror BEFORE the stock write: liquidation pricing inside
    // restockShopifyVariantByGtin needs the stx_ row for the DB manual lock.
    let db: ApplyScanResult["db"];
    if (hit.match) {
      db = await ensureStxSupplierForGtin(gtin, input.dryRun, warnings, {
        slug: hit.match.productHandle,
        sizeEu: hit.match.variantTitle,
      });
    }

    const restock = await restockShopifyVariantByGtin({
      gtin,
      quantity: input.quantity,
      salePrice: input.salePrice ?? null,
      compareAtPrice: input.compareAtPrice ?? null,
      dryRun: input.dryRun ?? false,
      locationId: input.locationId ?? null,
      requireExplicitLocation: true,
    });
    if (restock.found) {
      const outWarnings = [...warnings, ...restock.warnings];
      if (!db) {
        db = await ensureStxSupplierForGtin(gtin, input.dryRun, outWarnings);
      }
      fireConvergenceBackground(gtin, input.dryRun, input.locationId);
      return {
        ok: true,
        status: "restocked",
        gtin,
        shopify: { created: false, productId: restock.variant?.productId ?? null, restock },
        db,
        warnings: outWarnings,
      };
    }
    // Shape A fallback: GTIN absent on Shopify barcode — check local catalog sources
    // (KickDB, SupplierVariant, etc.) before giving up. This mirrors lookupScan cascade
    // step 2 and handles the case where the product is on Shopify but the GTIN barcode
    // was never written (shopify-exists-no-gtin path).
    //
    // IMPORTANT: pass local.slug only (real KickDB URL key). Never pass local.styleSku
    // as slug — a supplier/model SKU like "3WF10383879" is not a KickDB handle and
    // must NOT flow into tryKickdbAutoRestock or createProductFullFlow (false-success
    // bug: spurious GTIN confirmation + junk product creation). requireSizeConfirmation
    // ForExistingProduct has an additional isRealKickdbHandle guard as belt-and-braces.
    try {
      const local = await resolveGtinFromLocalSources(gtin);
      if (local && (local.slug || local.styleSku)) {
        console.log("[RESTOCK][SCAN][SHAPE-A] Local source fallback", {
          gtin,
          source: local.source,
          slug: local.slug,
          styleSku: local.styleSku,
        });
        const catalogResult = await requireSizeConfirmationForExistingProduct({
          gtin,
          slug: local.slug,   // real KickDB URL key only; never local.styleSku
          styleSku: local.styleSku,
          matchedSizeEu: sanitizeEuSizeForCreate(local.sizeEu),
          matchedSizeUs: local.sizeUs,
          gtinConfirmed: local.source === "kickdb-variant",
          quantity: input.quantity,
          locationId: input.locationId ?? null,
          dryRun: input.dryRun,
          salePrice: input.salePrice ?? null,
          compareAtPrice: input.compareAtPrice ?? null,
          warnings,
        });
        if (catalogResult) return catalogResult;
      }
    } catch (localErr: any) {
      warnings.push(`Local source fallback échoué: ${localErr?.message ?? localErr}`);
    }

    return {
      ok: false,
      status: "error",
      gtin,
      error: "GTIN pas sur Shopify — fournir un identifiant (slug/SKU) pour créer le produit",
      warnings,
    };
  }

  // --- Shape B: identifier provided (scan/return where product may need creating) ---
  // KEY PRINCIPLE: Shopify link = GTIN + Bussigny location. The product almost
  // always already exists on Shopify — in that case we ONLY bump Bussigny stock
  // and never recreate. Full product creation is the exception (GTIN absent).

  // B.0 — Resolve identifier -> canonical slug. Best-effort: the slug is only
  // needed for the DB export import. A failure here must NOT block the Shopify
  // Bussigny restock when the product already exists.
  let slug: string | null = null;
  let slugResolveError: string | null = null;
  try {
    const resolved = await resolveProductIdentifier(String(input.identifier).trim());
    if (resolved.slug) {
      slug = resolved.slug;
    } else {
      slugResolveError = resolved.error ?? "slug introuvable";
    }
  } catch (error: any) {
    slugResolveError = error?.message ?? String(error);
  }

  // B.1 — DB upsert for Galaxus/Decathlon export (THE_ row). Independent of
  // whether the product exists on Shopify. Non-fatal; skipped without a slug.
  async function runDbImport(sizeEu?: string | null): Promise<ApplyScanResult["db"]> {
    // Manual-only GTINs (wrong KickDB match / Shopify-only stock) must never
    // get an STX supplier row.
    if (isManualOnlyGtin(gtin)) {
      warnings.push(
        `Import DB ignoré: GTIN ${gtin} est manuel-only (pas de StockX / marketplace auto).`
      );
      return { ok: true, importedVariantsCount: 0, errors: [], warnings: ["manual_only_gtin"] };
    }
    if (!slug) {
      warnings.push(
        `Import DB (Galaxus/Decathlon) ignoré: slug non résolu (${slugResolveError ?? "inconnu"})`
      );
      return { ok: false, errors: [`slug_unresolved: ${slugResolveError ?? "unknown"}`] };
    }
    try {
      // Scan intake always force-imports: if the operator physically has the
      // item on the shelf, we want a supplier row so marketplace feeds can
      // publish it, regardless of the express-price filter (clothing, niche
      // sizes, low-ask variants — all valid to sell when we own stock).
      const imported = await importStxProductByInput(slug, {
        forceImport: true,
        targetGtin: gtin,
        attachGtin: gtin,
        attachSizeEu: sizeEu ?? null,
        overwriteGtinOnAttach: true,
      });
      if (!imported.ok) {
        warnings.push(
          `Import DB (Galaxus/Decathlon) échoué: ${imported.errors.join("; ") || "raison inconnue"}`
        );
      }
      return {
        ok: imported.ok,
        importedVariantsCount: imported.importedVariantsCount,
        errors: imported.errors,
        warnings: imported.warnings,
      };
    } catch (error: any) {
      warnings.push(`Import DB (Galaxus/Decathlon) erreur: ${error?.message ?? error}`);
      return { ok: false, errors: [error?.message ?? String(error)] };
    }
  }

  // B.2 — GTIN already on Shopify? Just adjust Bussigny stock, NEVER recreate.
  // DB import runs BEFORE the stock write so the liquidation pricing inside
  // restockShopifyVariantByGtin sees a fresh stx_ row (and the scanned GTIN is
  // stamped on the matching KickDB size).
  const preHit = await findShopifyVariantByGtin(gtin).catch(() => null);
  let dbExisting: ApplyScanResult["db"];
  if (preHit?.match && !preHit.ambiguous) {
    dbExisting = await runDbImport(preHit.match.variantTitle);
  }
  const existing = await restockShopifyVariantByGtin({
    gtin,
    quantity: input.quantity,
    salePrice: input.salePrice ?? null,
    compareAtPrice: input.compareAtPrice ?? null,
    dryRun: input.dryRun ?? false,
    locationId: input.locationId ?? null,
    requireExplicitLocation: true,
  });
  if (existing.found) {
    if (!dbExisting) dbExisting = await runDbImport();
    const outWarnings = [...warnings, ...existing.warnings];
    fireConvergenceBackground(gtin, input.dryRun, input.locationId);
    return {
      ok: true,
      status: "restocked",
      gtin,
      shopify: { created: false, productId: existing.variant?.productId ?? null, restock: existing },
      db: dbExisting,
      warnings: outWarnings,
    };
  }

  // B.3 — GTIN absent on Shopify: block duplicate create if product already exists.
  const duplicateGuard = await requireSizeConfirmationForExistingProduct({
    gtin,
    slug,
    styleSku: String(input.identifier ?? "").trim() || null,
    identifier: input.identifier ?? null,
    quantity: input.quantity,
    locationId: input.locationId ?? null,
    dryRun: input.dryRun,
    salePrice: input.salePrice ?? null,
    compareAtPrice: input.compareAtPrice ?? null,
    warnings,
  });
  if (duplicateGuard) {
    duplicateGuard.db = await runDbImport();
    return duplicateGuard;
  }

  // B.3b — Non-StockX catalog good (Pokémon / TCG / card games / accessory):
  // these live only in our DB SupplierVariant table (no StockX slug, no size
  // matrix). The Python StockX pipeline cannot build them, so create a simple
  // sizeless product directly from DB data (title / brand / type / image /
  // price / GTIN) then stock at the physical location.
  if (!isManualOnlyGtin(gtin)) {
    const simpleSource = await loadSimpleCatalogSourceByGtin(gtin);
    if (simpleSource) {
      const simple = await createSimpleCatalogProduct(gtin, {
        manualSellPrice: input.salePrice ?? null,
        dryRun: input.dryRun,
      });
      warnings.push(...simple.warnings);
      if (!simple.ok) {
        return {
          ok: false,
          status: simple.error === "manual_price_required" ? "manual-price-required" : "error",
          gtin,
          error: simple.error ?? "Création produit catalogue échouée",
          warnings,
        };
      }
      if (input.dryRun) {
        return {
          ok: true,
          status: "created-restocked",
          gtin,
          shopify: { created: true, productId: simple.productId },
          warnings,
        };
      }
      const restock = await restockShopifyVariantByGtin({
        gtin,
        quantity: input.quantity,
        salePrice: input.salePrice ?? simple.priceUsed ?? null,
        compareAtPrice: input.compareAtPrice ?? null,
        dryRun: false,
        locationId: input.locationId ?? null,
        variantId: simple.variantId ?? undefined,
        requireExplicitLocation: true,
      });
      if (!restock.found) {
        return {
          ok: false,
          status: "error",
          gtin,
          error: restock.warnings.join("; ") || "Restock produit catalogue échoué",
          warnings: [...warnings, ...restock.warnings],
        };
      }
      return {
        ok: true,
        status: "created-restocked",
        gtin,
        shopify: { created: true, productId: simple.productId, restock },
        warnings: [...warnings, ...restock.warnings],
      };
    }
  }

  if (!slug) {
    return {
      ok: false,
      status: "error",
      gtin,
      error: `GTIN absent sur Shopify et identifiant non résolu (${slugResolveError ?? "inconnu"}) — impossible de créer`,
      warnings,
    };
  }

  // B.4 — Shopify full create (Python pipeline) — only when product truly absent.
  const created = await createProductFullFlow(slug, { physicalGtin: gtin });
  if (!created.ok) {
    return {
      ok: false,
      status: "error",
      gtin,
      slug,
      error: `Création Shopify échouée: ${created.error ?? "inconnue"}`,
      warnings,
    };
  }

  // B.5 — DB create for Galaxus/Decathlon export (non-fatal on failure)
  const db = await runDbImport();

  // B.6 — Restock by scanned GTIN (now that the product exists)
  const restock = await restockShopifyVariantByGtin({
    gtin,
    quantity: input.quantity,
    salePrice: input.salePrice ?? null,
    compareAtPrice: input.compareAtPrice ?? null,
    dryRun: input.dryRun ?? false,
    locationId: input.locationId ?? null,
    requireExplicitLocation: true,
  });
  if (restock.found) {
    const outWarnings = [...warnings, ...restock.warnings];
    fireConvergenceBackground(gtin, input.dryRun, input.locationId);
    return {
      ok: true,
      status: "created-restocked",
      gtin,
      slug,
      shopify: { created: created.action === "create", productId: created.productId, restock },
      db,
      warnings: outWarnings,
    };
  }

  // B.7 — Guard: scanned GTIN matches no created barcode -> size confirmation
  if (!created.productId) {
    return {
      ok: false,
      status: "error",
      gtin,
      slug,
      db,
      error: "Produit créé mais id Shopify manquant",
      warnings,
    };
  }
  const variants = mapVariantChoices(await listProductVariants(created.productId));
  const { matchedSizeEu, matchedSizeUs, gtinConfirmed } = await resolveMatchedSizesForGtin({
    gtin,
    slug,
  });
  const auto = await tryKickdbAutoRestock({
    gtin,
    slug,
    productId: created.productId,
    matchedSizeEu,
    matchedSizeUs,
    gtinConfirmed,
    quantity: input.quantity,
    locationId: input.locationId ?? null,
    dryRun: input.dryRun,
    salePrice: input.salePrice ?? null,
    compareAtPrice: input.compareAtPrice ?? null,
    warnings,
    created: created.action === "create",
  });
  if (auto) {
    auto.db = db;
    return auto;
  }
  return await buildSizeConfirmationResult({
    gtin,
    slug,
    productId: created.productId,
    created: created.action === "create",
    variants,
    matchedSizeEu,
    matchedSizeUs,
    gtinConfirmed,
    db,
    warnings: [
      ...warnings,
      `GTIN scanné ${gtin} ne matche aucun barcode — confirmer la taille manuellement`,
    ],
  });
}

/**
 * Convenience for direct add-stock when the size is known by EU title
 * (used by return flows, not the scan UI).
 */
export async function addStockAtBussignyBySize(input: {
  productId: string;
  sizeEu: string;
  quantity: number;
  gtinToWrite?: string | null;
}): Promise<{ ok: boolean; variantId?: string; error?: string }> {
  const variants = await listProductVariants(input.productId);
  const match = variants.find((v) => sizeTitlesMatch(v.title, input.sizeEu));
  if (!match) {
    return { ok: false, error: `Taille "${input.sizeEu}" introuvable sur le produit` };
  }
  if (!match.inventoryItemId) {
    return { ok: false, error: "Variante sans inventory item" };
  }

  if (input.gtinToWrite) {
    await setVariantBarcode({
      productId: input.productId,
      variantId: match.variantId,
      barcode: cleanGtin(input.gtinToWrite),
    });
  }

  const { locationId } = await resolveBussignyLocationId();
  if (!locationId) {
    return { ok: false, error: "Location Bussigny introuvable" };
  }
  await activateInventoryAtLocation({
    inventoryItemId: match.inventoryItemId,
    locationId,
  });
  await adjustInventoryAtLocation({
    inventoryItemId: match.inventoryItemId,
    locationId,
    delta: input.quantity,
    allowWhenCommitted: true,
  });
  return { ok: true, variantId: match.variantId };
}
