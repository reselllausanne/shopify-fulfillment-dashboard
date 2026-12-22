import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { findShopifyVariantsByGtin } from "@/shopify/catalog/graphql";
import { expandGtinLookupCandidates } from "@/shopify/restock/gtinAliasLookup";
import { standardGtin } from "@/shopify/restock/gtinNormalize";
import { getLocationConfig } from "@/shopify/inventory/locationConfig";
import { isEssentialsShopifyVariant } from "@/shopify/inventory/essentialsProduct";
import { isInStockFixedPriceProduct } from "@/shopify/inventory/inStockFixedPrice";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import { upsertLocationStockRow } from "@/shopify/inventory/locationMirror";
import {
  resolveProviderKeyForGtin,
  upsertShopifyListingState,
} from "@/shopify/restock/channelListingState";
import { BUSSIGNY_LOCATION_NAME_MATCH } from "@/shopify/orders/physicalFulfillmentLocations";

/**
 * Phase 0 foundation for the restock flow.
 *
 * Given a GTIN, locate the matching Shopify variant, push physical stock to the
 * dedicated "Bussigny" warehouse location, and (optionally) put the variant on
 * sale. All writes are gated behind an explicit dry-run flag so the flow can be
 * validated before touching the live store.
 *
 * This module intentionally does NOT create products. When no variant matches
 * the GTIN, `restockShopifyVariantByGtin` returns `{ found: false }` and the
 * caller is expected to run the full product-creation flow (see
 * `createProductFullFlow` placeholder in the restock orchestrator).
 */

type ShopifyUserError = {
  field?: string[] | null;
  message: string;
  code?: string | null;
};

function isAlreadyActivatedError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("already activated") ||
    m.includes("already stocked") ||
    m.includes("inventory has already been activated")
  );
}

const LOCATIONS_LIST_QUERY = /* GraphQL */ `
query RestockLocations($first: Int!) {
  locations(first: $first, sortKey: NAME, includeInactive: false) {
    nodes {
      id
      name
    }
  }
}
`;

const VARIANT_DETAIL_QUERY = /* GraphQL */ `
query RestockVariantDetail($id: ID!) {
  productVariant(id: $id) {
    id
    title
    sku
    price
    compareAtPrice
    barcode
    product {
      id
      title
      status
      handle
      tags
    }
    inventoryItem {
      id
    }
  }
}
`;

// Admin API 2026-04+ / 2026-07:
// - inventory* mutations require @idempotent(key: ...)
// - InventoryChangeInput.changeFromQuantity is mandatory (int OR explicit null)
const INVENTORY_ADJUST_MUTATION = /* GraphQL */ `
mutation RestockInventoryAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup {
      reason
      changes { name delta }
    }
    userErrors {
      field
      message
      code
    }
  }
}
`;

const INVENTORY_ACTIVATE_MUTATION = /* GraphQL */ `
mutation RestockInventoryActivate($inventoryItemId: ID!, $locationId: ID!, $available: Int, $idempotencyKey: String!) {
  inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) @idempotent(key: $idempotencyKey) {
    inventoryLevel {
      id
    }
    userErrors {
      field
      message
    }
  }
}
`;

const VARIANT_BARCODE_MUTATION = /* GraphQL */ `
mutation RestockVariantBarcode($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants {
      id
      barcode
    }
    userErrors {
      field
      message
    }
  }
}
`;

const VARIANT_SALE_PRICE_MUTATION = /* GraphQL */ `
mutation RestockVariantSalePrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants {
      id
      price
      compareAtPrice
    }
    userErrors {
      field
      message
    }
  }
}
`;

const VARIANT_INVENTORY_COST_MUTATION = /* GraphQL */ `
mutation RestockVariantInventoryCost($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants {
      id
      inventoryItem {
        id
        unitCost {
          amount
        }
      }
    }
    userErrors {
      field
      message
    }
  }
}
`;

function assertNoUserErrors(userErrors: ShopifyUserError[] | undefined, action: string) {
  if (!userErrors || userErrors.length === 0) return;
  const messages = userErrors.map((item) => item.message).join("; ");
  throw new Error(`${action} failed: ${messages}`);
}

export function isRestockDryRun(): boolean {
  // Safe by default: only real writes when SHOPIFY_RESTOCK_DRY_RUN=0.
  return String(process.env.SHOPIFY_RESTOCK_DRY_RUN ?? "1").trim() !== "0";
}

let cachedBussignyLocationId: string | null = null;

/**
 * Resolve the "in stock warehouse Bussigny" location id.
 * Priority: explicit env var, then case-insensitive name match on live locations.
 * Kept for backward compat; new code should use `resolvePhysicalLocationId`.
 */
export async function resolveBussignyLocationId(options: { force?: boolean } = {}): Promise<{
  locationId: string | null;
  source: "env" | "name-match" | "not-found";
  candidates?: Array<{ id: string; name: string }>;
}> {
  const envId = String(process.env.SHOPIFY_BUSSIGNY_LOCATION_ID ?? "").trim();
  if (envId) {
    return { locationId: envId, source: "env" };
  }

  if (!options.force && cachedBussignyLocationId) {
    return { locationId: cachedBussignyLocationId, source: "name-match" };
  }

  const { data, errors } = await shopifyGraphQL<{
    locations: { nodes: Array<{ id: string; name: string }> };
  }>(LOCATIONS_LIST_QUERY, { first: 50 });
  if (errors?.length) {
    throw new Error(`Shopify locations query failed: ${errors.map((e) => e.message).join("; ")}`);
  }

  const nodes = data?.locations?.nodes ?? [];
  const bussigny = nodes.find((node) => BUSSIGNY_LOCATION_NAME_MATCH.test(node.name));
  if (bussigny) {
    cachedBussignyLocationId = bussigny.id;
    return { locationId: bussigny.id, source: "name-match" };
  }

  return { locationId: null, source: "not-found", candidates: nodes };
}

/**
 * Resolve a valid PHYSICAL Shopify location id for the scan-in flow.
 *
 * Order:
 *   1. Explicit `preferredId` — must match one of the configured physical
 *      locations (Bussigny/Antica/Lab/COLD BIEN). Rejected otherwise so a bad UI
 *      selection can't accidentally write to the dropship (online) location.
 *   2. Fall back to Bussigny via `resolveBussignyLocationId` (existing behavior).
 */
export async function resolvePhysicalLocationId(preferredId?: string | null): Promise<{
  locationId: string | null;
  source: "explicit" | "env" | "name-match" | "not-found" | "invalid";
  name?: string | null;
  candidates?: Array<{ id: string; name: string }>;
}> {
  // Lazy import avoids a top-level cycle: locationConfig -> physicalAvailability path.
  const { PHYSICAL_LOCATIONS, getLocationConfig } = await import("@/shopify/inventory/locationConfig");

  if (preferredId && preferredId.trim()) {
    const cfg = getLocationConfig(preferredId.trim());
    if (cfg && cfg.sourceType === "physical") {
      return { locationId: cfg.id, source: "explicit", name: cfg.name };
    }
    // Given but not a known physical location — reject to avoid writing to
    // dropship or an unknown id.
    return {
      locationId: null,
      source: "invalid",
      candidates: PHYSICAL_LOCATIONS.map((l) => ({ id: l.id, name: l.name })),
    };
  }

  const fallback = await resolveBussignyLocationId();
  const nameFromCfg = fallback.locationId ? getLocationConfig(fallback.locationId)?.name : null;
  return { ...fallback, name: nameFromCfg ?? null };
}

const INVENTORY_LEVEL_QUERY = /* GraphQL */ `
query RestockInventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
  inventoryItem(id: $inventoryItemId) {
    id
    inventoryLevel(locationId: $locationId) {
      quantities(names: ["available", "committed"]) {
        name
        quantity
      }
    }
  }
}
`;

function quantityFromLevel(
  level: { quantities: Array<{ name: string; quantity: number }> } | null | undefined,
  name: string
): number | null {
  if (!level) return null;
  const row = level.quantities.find((q) => q.name === name);
  return row ? row.quantity : null;
}

async function loadInventoryLevelQuantities(input: {
  inventoryItemId: string;
  locationId: string;
}): Promise<{ available: number | null; committed: number | null }> {
  const { data, errors } = await shopifyGraphQL<{
    inventoryItem: {
      inventoryLevel: {
        quantities: Array<{ name: string; quantity: number }>;
      } | null;
    } | null;
  }>(INVENTORY_LEVEL_QUERY, {
    inventoryItemId: input.inventoryItemId,
    locationId: input.locationId,
  });
  if (errors?.length) {
    throw new Error(`Shopify inventory level failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  const level = data?.inventoryItem?.inventoryLevel;
  return {
    available: quantityFromLevel(level, "available"),
    committed: quantityFromLevel(level, "committed"),
  };
}

/** Current `available` quantity for an inventory item at a location (null if not stocked). */
export async function getInventoryAvailableAtLocation(input: {
  inventoryItemId: string;
  locationId: string;
}): Promise<number | null> {
  const { available } = await loadInventoryLevelQuantities(input);
  return available;
}

/** Units reserved by unfulfilled order lines at this location. */
export async function getInventoryCommittedAtLocation(input: {
  inventoryItemId: string;
  locationId: string;
}): Promise<number> {
  const { committed } = await loadInventoryLevelQuantities(input);
  return Math.max(0, committed ?? 0);
}

export type ShopifyVariantDetail = {
  variantId: string;
  productId: string;
  productTitle: string | null;
  productStatus: string | null;
  productHandle: string | null;
  /** Product tags from Shopify (e.g. jmoney-kicks). */
  productTags: string[];
  /** Variant option title — our catalog uses the EU size (e.g. "37.5"). */
  variantTitle: string | null;
  inventoryItemId: string | null;
  sku: string | null;
  barcode: string | null;
  price: number | null;
  compareAtPrice: number | null;
  onSale: boolean;
};

function toNumber(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function getShopifyVariantDetail(
  variantId: string
): Promise<ShopifyVariantDetail | null> {
  const { data, errors } = await shopifyGraphQL<{
    productVariant: {
      id: string;
      title: string | null;
      sku: string | null;
      price: string | null;
      compareAtPrice: string | null;
      barcode: string | null;
      product: {
        id: string;
        title: string | null;
        status: string | null;
        handle: string | null;
        tags: string[] | null;
      } | null;
      inventoryItem: { id: string } | null;
    } | null;
  }>(VARIANT_DETAIL_QUERY, { id: variantId });
  if (errors?.length) {
    throw new Error(`Shopify variant detail failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  const node = data?.productVariant;
  if (!node?.id || !node.product?.id) return null;

  const price = toNumber(node.price);
  const compareAtPrice = toNumber(node.compareAtPrice);
  return {
    variantId: node.id,
    productId: node.product.id,
    productTitle: node.product.title ?? null,
    productStatus: node.product.status ?? null,
    productHandle: node.product.handle ?? null,
    productTags: Array.isArray(node.product.tags) ? node.product.tags.map(String) : [],
    variantTitle: node.title ?? null,
    inventoryItemId: node.inventoryItem?.id ?? null,
    sku: node.sku ?? null,
    barcode: node.barcode ?? null,
    price,
    compareAtPrice,
    onSale: compareAtPrice != null && price != null && compareAtPrice > price,
  };
}

/**
 * Find the single best Shopify variant for a GTIN. When multiple variants share
 * the barcode (duplicate-listing risk), returns all matches so the caller can
 * decide (do NOT blindly write to an ambiguous match).
 */
export async function findShopifyVariantByGtin(gtin: string): Promise<{
  match: ShopifyVariantDetail | null;
  ambiguous: boolean;
  rawMatches: Array<{ variantId: string; productId: string; sku: string | null }>;
}> {
  const lookupCandidates = await expandGtinLookupCandidates(gtin);
  const seenVariant = new Set<string>();
  const rawMatches: Array<{ variantId: string; productId: string; sku: string | null }> = [];

  // findShopifyVariantsByGtin already searches every zero-padded form: one call per distinct article code.
  for (const candidate of new Set(lookupCandidates.map((c) => standardGtin(c) || c))) {
    const rows = await findShopifyVariantsByGtin(candidate);
    for (const r of rows) {
      if (seenVariant.has(r.variantId)) continue;
      seenVariant.add(r.variantId);
      rawMatches.push({
        variantId: r.variantId,
        productId: r.productId,
        sku: r.sku,
      });
    }
  }

  if (rawMatches.length === 0) {
    return { match: null, ambiguous: false, rawMatches };
  }
  const detail = await getShopifyVariantDetail(rawMatches[0]!.variantId);
  return { match: detail, ambiguous: rawMatches.length > 1, rawMatches };
}

/** All Shopify variants sharing a GTIN (for staff disambiguation UI). */
export async function listShopifyVariantsByGtinDetailed(gtin: string): Promise<ShopifyVariantDetail[]> {
  const lookupCandidates = await expandGtinLookupCandidates(gtin);
  const seenVariant = new Set<string>();
  const variantIds: string[] = [];
  // findShopifyVariantsByGtin already searches every zero-padded form: one call per distinct article code.
  for (const candidate of new Set(lookupCandidates.map((c) => standardGtin(c) || c))) {
    const rows = await findShopifyVariantsByGtin(candidate);
    for (const r of rows) {
      if (seenVariant.has(r.variantId)) continue;
      seenVariant.add(r.variantId);
      variantIds.push(r.variantId);
    }
  }
  const details = await Promise.all(variantIds.map((id) => getShopifyVariantDetail(id)));
  return details.filter((d): d is ShopifyVariantDetail => Boolean(d));
}

/**
 * Add (not set) quantity at a location — repeated scans accumulate stock.
 *
 * API 2026-07: every change MUST include changeFromQuantity (int or null).
 * We read current available and pass it (CAS). On STALE, re-read + retry once.
 * Falls back to changeFromQuantity: null only if level missing after activate.
 *
 * Positive deltas refuse by default when Shopify "committed" (reserved on
 * unfulfilled orders) is > 0 — avoids accidental double-count outside restock.
 * Physical restock / scan paths pass `allowWhenCommitted: true` so duplicates
 * and re-scans still increment available; caller may surface `committedWarning`.
 */
export async function adjustInventoryAtLocation(input: {
  inventoryItemId: string;
  locationId: string;
  delta: number;
  /** Stable key for marketplace sale hooks; random UUID when omitted. */
  idempotencyKey?: string;
  reason?: string;
  referenceDocumentUri?: string;
  /**
   * Physical warehouse restock: allow +delta even if units are committed.
   * Non-restock callers keep the hard refuse.
   */
  allowWhenCommitted?: boolean;
}): Promise<{ committedWarning?: string }> {
  const delta = Math.trunc(input.delta);
  if (delta === 0) return {};

  let committedWarning: string | undefined;
  if (delta > 0) {
    const committed = await getInventoryCommittedAtLocation({
      inventoryItemId: input.inventoryItemId,
      locationId: input.locationId,
    });
    if (committed > 0) {
      if (!input.allowWhenCommitted) {
        throw new Error(
          `Refusing +${delta} at location: ${committed} unit(s) committed on unfulfilled order(s) (would double-count on hand)`
        );
      }
      committedWarning = `${committed} unit(s) committed on unfulfilled order(s) — still adding +${delta} (restock allows duplicates)`;
    }
  }

  let attempt = 0;
  let lastError: Error | null = null;
  while (attempt < 2) {
    attempt += 1;
    const current = await getInventoryAvailableAtLocation({
      inventoryItemId: input.inventoryItemId,
      locationId: input.locationId,
    });
    // Explicit null when level absent (activate should have created it).
    const changeFromQuantity = current == null ? null : current;

    const { data, errors } = await shopifyGraphQL<{
      inventoryAdjustQuantities: { userErrors: ShopifyUserError[] };
    }>(INVENTORY_ADJUST_MUTATION, {
      input: {
        name: "available",
        reason: input.reason ?? "received",
        referenceDocumentUri:
          input.referenceDocumentUri ??
          `gid://resell-lausanne/RestockScan/${Date.now()}`,
        changes: [
          {
            inventoryItemId: input.inventoryItemId,
            locationId: input.locationId,
            delta,
            changeFromQuantity,
          },
        ],
      },
      idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    });
    if (errors?.length) {
      lastError = new Error(
        `Shopify inventoryAdjustQuantities failed: ${errors.map((e) => e.message).join("; ")}`
      );
      break;
    }
    const userErrors = data?.inventoryAdjustQuantities?.userErrors ?? [];
    if (userErrors.length === 0) return { committedWarning };

    const stale = userErrors.some(
      (e) =>
        String(e.code ?? "").toUpperCase() === "CHANGE_FROM_QUANTITY_STALE" ||
        e.message.toLowerCase().includes("changefromquantity")
    );
    if (stale && attempt < 2) continue;
    lastError = new Error(
      `inventoryAdjustQuantities failed: ${userErrors.map((e) => e.message).join("; ")}`
    );
    break;
  }
  throw lastError ?? new Error("inventoryAdjustQuantities failed");
}

/**
 * Activate inventory item at a location (creates InventoryLevel at qty 0).
 * Idempotent: "already activated" is treated as success.
 */
export async function activateInventoryAtLocation(input: {
  inventoryItemId: string;
  locationId: string;
}): Promise<void> {
  // Already active? Skip mutation.
  const existing = await getInventoryAvailableAtLocation({
    inventoryItemId: input.inventoryItemId,
    locationId: input.locationId,
  });
  if (existing != null) return;

  const { data, errors } = await shopifyGraphQL<{
    inventoryActivate: {
      inventoryLevel: { id: string } | null;
      userErrors: ShopifyUserError[];
    };
  }>(INVENTORY_ACTIVATE_MUTATION, {
    inventoryItemId: input.inventoryItemId,
    locationId: input.locationId,
    available: 0,
    idempotencyKey: crypto.randomUUID(),
  });
  if (errors?.length) {
    const msg = errors.map((e) => e.message).join("; ");
    if (isAlreadyActivatedError(msg)) return;
    throw new Error(`Shopify inventoryActivate failed: ${msg}`);
  }
  const userErrors = data?.inventoryActivate?.userErrors ?? [];
  if (userErrors.length) {
    const msg = userErrors.map((e) => e.message).join("; ");
    if (isAlreadyActivatedError(msg)) return;
    throw new Error(`inventoryActivate failed: ${msg}`);
  }
}

/** Overwrite a variant barcode (e.g. physical box GTIN differs from KickDB data). */
export async function setVariantBarcode(input: {
  productId: string;
  variantId: string;
  barcode: string;
}): Promise<void> {
  const { data, errors } = await shopifyGraphQL<{
    productVariantsBulkUpdate: {
      productVariants: Array<{ id: string; barcode: string | null }>;
      userErrors: ShopifyUserError[];
    };
  }>(VARIANT_BARCODE_MUTATION, {
    productId: input.productId,
    variants: [{ id: input.variantId, barcode: standardGtin(input.barcode) || input.barcode }],
  });
  if (errors?.length) {
    throw new Error(`Shopify barcode update failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  assertNoUserErrors(data?.productVariantsBulkUpdate?.userErrors, "productVariantsBulkUpdate");
}

/** Remove barcode from a variant (duplicate GTIN cleanup). */
export async function clearVariantBarcode(input: {
  productId: string;
  variantId: string;
}): Promise<void> {
  const { data, errors } = await shopifyGraphQL<{
    productVariantsBulkUpdate: {
      productVariants: Array<{ id: string; barcode: string | null }>;
      userErrors: ShopifyUserError[];
    };
  }>(VARIANT_BARCODE_MUTATION, {
    productId: input.productId,
    variants: [{ id: input.variantId, barcode: "" }],
  });
  if (errors?.length) {
    throw new Error(`Shopify barcode clear failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  assertNoUserErrors(data?.productVariantsBulkUpdate?.userErrors, "productVariantsBulkUpdate");
}

export async function applyVariantSalePrice(input: {
  productId: string;
  variantId: string;
  salePrice: number;
  compareAtPrice: number | null;
}): Promise<void> {
  if (isAdminOnlyShopifyVariant(input.variantId, input.productId)) {
    return;
  }
  const variantPayload: Record<string, unknown> = {
    id: input.variantId,
    price: input.salePrice.toFixed(2),
  };
  if (input.compareAtPrice != null) {
    variantPayload.compareAtPrice = input.compareAtPrice.toFixed(2);
  }

  const { data, errors } = await shopifyGraphQL<{
    productVariantsBulkUpdate: {
      productVariants: Array<{ id: string; price: string; compareAtPrice: string | null }>;
      userErrors: ShopifyUserError[];
    };
  }>(VARIANT_SALE_PRICE_MUTATION, {
    productId: input.productId,
    variants: [variantPayload],
  });
  if (errors?.length) {
    throw new Error(`Shopify sale price update failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  assertNoUserErrors(data?.productVariantsBulkUpdate?.userErrors, "productVariantsBulkUpdate");
}

/** Set Shopify inventory item unit cost (CHF). Used by normal restock → cost 0. */
export async function setVariantInventoryCost(input: {
  productId: string;
  variantId: string;
  cost: number;
}): Promise<void> {
  if (isAdminOnlyShopifyVariant(input.variantId, input.productId)) {
    return;
  }
  const cost = Number(input.cost);
  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error(`Invalid inventory cost: ${input.cost}`);
  }

  const { data, errors } = await shopifyGraphQL<{
    productVariantsBulkUpdate: {
      productVariants: Array<{ id: string }>;
      userErrors: ShopifyUserError[];
    };
  }>(VARIANT_INVENTORY_COST_MUTATION, {
    productId: input.productId,
    variants: [
      {
        id: input.variantId,
        inventoryItem: { cost: cost.toFixed(2) },
      },
    ],
  });
  if (errors?.length) {
    throw new Error(`Shopify inventory cost update failed: ${errors.map((e) => e.message).join("; ")}`);
  }
  assertNoUserErrors(data?.productVariantsBulkUpdate?.userErrors, "productVariantsBulkUpdate");
}

export type RestockShopifyResult = {
  found: boolean;
  dryRun: boolean;
  gtin: string;
  ambiguous?: boolean;
  variant?: ShopifyVariantDetail;
  locationId?: string | null;
  plannedStock?: number;
  plannedSalePrice?: number | null;
  alreadyOnSale?: boolean;
  actions: string[];
  warnings: string[];
};

/**
 * Core Phase 0 operation: locate a variant by GTIN, add physical stock at the
 * Bussigny location, and optionally put it on sale.
 *
 * Returns `{ found: false }` when no variant matches — caller must then create
 * the product via the full creation flow.
 */
export async function restockShopifyVariantByGtin(input: {
  gtin: string;
  quantity: number;
  salePrice?: number | null;
  /** Operator compare-at (CHF). Used when salePrice is set. */
  compareAtPrice?: number | null;
  dryRun?: boolean;
  /** When set (GTIN disambiguation), restock this variant directly. */
  variantId?: string | null;
  /**
   * Physical location id. Scan UI MUST pass this.
   * When `requireExplicitLocation` is true (scan API), missing/invalid id
   * aborts — never silent-fallback to Bussigny (that caused wrong-location writes).
   */
  locationId?: string | null;
  requireExplicitLocation?: boolean;
}): Promise<RestockShopifyResult> {
  const dryRun = input.dryRun ?? isRestockDryRun();
  const gtin = String(input.gtin ?? "").trim();
  const actions: string[] = [];
  const warnings: string[] = [];

  if (!gtin) {
    return { found: false, dryRun, gtin, actions, warnings: ["Empty GTIN"] };
  }

  let match: ShopifyVariantDetail | null = null;
  let ambiguous = false;
  const explicitVariantId = String(input.variantId ?? "").trim();
  if (explicitVariantId) {
    match = await getShopifyVariantDetail(explicitVariantId);
    if (!match) {
      return {
        found: false,
        dryRun,
        gtin,
        ambiguous: false,
        actions,
        warnings: [`Variant ${explicitVariantId} not found on Shopify`],
      };
    }
  } else {
    const hit = await findShopifyVariantByGtin(gtin);
    match = hit.match;
    ambiguous = hit.ambiguous;
  }

  if (!match) {
    return {
      found: false,
      dryRun,
      gtin,
      ambiguous: false,
      actions,
      warnings: ["No Shopify variant matches this GTIN — create product first"],
    };
  }
  if (ambiguous) {
    const dupes = await listShopifyVariantsByGtinDetailed(gtin);
    warnings.push(
      `Multiple Shopify variants share GTIN ${gtin}: ${dupes
        .map((m) => m.sku ?? m.variantId)
        .join(", ")} — pick the correct product before restock`
    );
  }

  if (ambiguous && !explicitVariantId) {
    return {
      found: true,
      dryRun,
      gtin,
      ambiguous: true,
      variant: match,
      locationId: null,
      actions,
      warnings,
    };
  }

  const { locationId, source, candidates, name: locationName } = await resolvePhysicalLocationId(
    input.locationId
  );

  // Scan UI path: hard-fail — never silent-fallback to Bussigny (wrong-location risk).
  if (input.requireExplicitLocation) {
    const explicit = String(input.locationId ?? "").trim();
    if (!explicit) {
      throw new Error(
        "locationId required — select Warehouse Bussigny / Antica Bottegas / THE LAB / COLD BIEN before restock"
      );
    }
    if (!locationId || source === "invalid") {
      throw new Error(
        `Invalid locationId "${explicit}". Valid: ${
          candidates?.map((c) => `${c.name}`).join(", ") ?? "physical locations only"
        }`
      );
    }
    if (source !== "explicit") {
      throw new Error(
        `Refusing restock: location resolved via ${source}, not UI selection (${explicit})`
      );
    }
  }

  if (!locationId) {
    const hint =
      source === "invalid"
        ? `Location "${input.locationId}" is not a known physical location. Valid: ${
            candidates?.map((c) => `${c.name} (${c.id})`).join(", ") ?? "none"
          }`
        : `Location not found. Candidates: ${candidates?.map((c) => c.name).join(", ") ?? "none"}`;
    warnings.push(hint);
    return {
      found: true,
      dryRun,
      gtin,
      ambiguous,
      variant: match,
      locationId: null,
      actions,
      warnings,
    };
  }
  actions.push(`location resolved via ${source}: ${locationName ?? locationId}`);

  const quantity = Math.max(0, Math.trunc(input.quantity));
  const salePrice = input.salePrice != null ? Number(input.salePrice) : null;
  const alreadyOnSale = match.onSale;
  const operatorCompareRaw =
    input.compareAtPrice != null ? Number(input.compareAtPrice) : null;
  const operatorCompareAt =
    operatorCompareRaw != null && Number.isFinite(operatorCompareRaw) ? operatorCompareRaw : null;

  // Operator compare-at wins. Else keep existing sale anchor / current list.
  let compareAtPrice: number | null = null;
  if (salePrice != null) {
    const { resolveOperatorCompareAt } = await import("@/shopify/restock/operatorRestockPrice");
    compareAtPrice = resolveOperatorCompareAt({
      salePrice,
      operatorCompareAt,
      currentPrice: match.price,
      currentCompareAt: match.compareAtPrice,
      alreadyOnSale,
    });
    if (alreadyOnSale && operatorCompareAt == null) {
      warnings.push(
        `Variant already on sale (price ${match.price}, compareAt ${match.compareAtPrice}) — keeping existing sale anchor`
      );
    }
  }

  if (!match.inventoryItemId) {
    warnings.push("Variant has no inventoryItem id — cannot set stock");
  }

  // Normal restock → cost 0. Manual-price restock (salePrice set) → leave cost alone.
  const setCostToZero = salePrice == null || !Number.isFinite(salePrice);

  if (dryRun) {
    actions.push(
      `[dry-run] would add +${quantity} stock at location ${locationId} for variant ${match.variantId}`
    );
    actions.push(
      `[dry-run] would zero Chemin dropship / Website stock for same inventory item`
    );
    if (setCostToZero) {
      actions.push(`[dry-run] would set inventory cost=0 (normal restock)`);
    } else {
      actions.push(`[dry-run] would leave inventory cost unchanged (manual-price restock)`);
      actions.push(
        `[dry-run] would set price=${salePrice!.toFixed(2)}${
          compareAtPrice != null ? ` compareAt=${compareAtPrice.toFixed(2)}` : ""
        }`
      );
    }
    return {
      found: true,
      dryRun,
      gtin,
      ambiguous,
      variant: match,
      locationId,
      plannedStock: quantity,
      plannedSalePrice: salePrice,
      alreadyOnSale,
      actions,
      warnings,
    };
  }

  if (match.inventoryItemId) {
    // Snapshot all physical locations BEFORE write — if another location's
    // available rises after our single-location adjust, reverse ours and abort.
    const { PHYSICAL_LOCATIONS } = await import("@/shopify/inventory/locationConfig");
    const beforeByLoc = new Map<string, number | null>();
    for (const loc of PHYSICAL_LOCATIONS) {
      beforeByLoc.set(
        loc.id,
        await getInventoryAvailableAtLocation({
          inventoryItemId: match.inventoryItemId,
          locationId: loc.id,
        })
      );
    }

    await activateInventoryAtLocation({
      inventoryItemId: match.inventoryItemId,
      locationId,
    });
    const adjustResult = await adjustInventoryAtLocation({
      inventoryItemId: match.inventoryItemId,
      locationId,
      delta: quantity,
      // Scan / physical restock: duplicates + committed units OK — always +qty.
      allowWhenCommitted: true,
    });
    if (adjustResult.committedWarning) {
      warnings.push(adjustResult.committedWarning);
    }

    for (const loc of PHYSICAL_LOCATIONS) {
      if (loc.id === locationId) continue;
      const after = await getInventoryAvailableAtLocation({
        inventoryItemId: match.inventoryItemId,
        locationId: loc.id,
      });
      const before = beforeByLoc.get(loc.id) ?? null;
      const beforeN = before ?? 0;
      const afterN = after ?? 0;
      if (afterN > beforeN) {
        // Undo our intended write; leave the other location alone (may be POS race).
        try {
          await adjustInventoryAtLocation({
            inventoryItemId: match.inventoryItemId,
            locationId,
            delta: -quantity,
          });
        } catch {
          /* best-effort undo */
        }
        throw new Error(
          `Safety abort: stock increased at ${loc.name} (+${afterN - beforeN}) while writing only to ${locationName ?? locationId}. Reverted +${quantity} at target.`
        );
      }
    }

    actions.push(`added +${quantity} stock at ${locationName ?? locationId} only`);

    // Physical restock invariant: same variant must not keep dropship/Website
    // (Chemin) qty > 0 — checkout would sell StockX stock while we hold physical.
    // ONLINE_LOCATION is Chemin only.
    try {
      const { ONLINE_LOCATION } = await import("@/shopify/inventory/locationConfig");
      const onlineLoc = ONLINE_LOCATION;
      if (onlineLoc && onlineLoc.id !== locationId) {
        const onlineAvailable =
          (await getInventoryAvailableAtLocation({
            inventoryItemId: match.inventoryItemId,
            locationId: onlineLoc.id,
          })) ?? 0;
        if (onlineAvailable > 0) {
          await adjustInventoryAtLocation({
            inventoryItemId: match.inventoryItemId,
            locationId: onlineLoc.id,
            delta: -onlineAvailable,
            idempotencyKey: `restock-zero-online:${match.inventoryItemId}:${onlineAvailable}`,
            reason: "correction",
            referenceDocumentUri: `gid://resell-lausanne/ScanRestock/${gtin}`,
          });
          actions.push(
            `zeroed dropship/Website (${onlineLoc.name}): was ${onlineAvailable} → 0`
          );
        } else {
          actions.push(`dropship/Website already 0 (${onlineLoc.name})`);
        }
        try {
          await upsertLocationStockRow(onlineLoc, {
            shopifyVariantId: match.variantId,
            inventoryItemId: match.inventoryItemId,
            sku: match.sku,
            gtin,
            available: 0,
          });
          actions.push(`mirror updated: available=0 at ${onlineLoc.name}`);
        } catch (mirrorOnlineErr: any) {
          warnings.push(
            `Dropship mirror zero failed (cron will catch up): ${mirrorOnlineErr?.message ?? mirrorOnlineErr}`
          );
        }
      }
    } catch (err: any) {
      warnings.push(`Dropship/Website zero failed: ${err?.message ?? err}`);
    }

    // Write mirror immediately so convergence / marketplace feeds don't wait
    // for the 30-min bulk sync cron. Raw SQL (not prisma model) — HMR-safe.
    try {
      const availableNow =
        (await getInventoryAvailableAtLocation({
          inventoryItemId: match.inventoryItemId,
          locationId,
        })) ?? quantity;
      const locCfg = getLocationConfig(locationId);
      if (!locCfg) {
        warnings.push(`Mirror skip: unknown location ${locationId}`);
      } else {
        await upsertLocationStockRow(locCfg, {
          shopifyVariantId: match.variantId,
          inventoryItemId: match.inventoryItemId,
          sku: match.sku,
          gtin,
          available: availableNow,
        });
        actions.push(`mirror updated: available=${availableNow} at ${locCfg.name}`);
      }
    } catch (err: any) {
      warnings.push(`Mirror update failed (cron will catch up): ${err?.message ?? err}`);
    }
  }

  if (setCostToZero && !isAdminOnlyShopifyVariant(match.variantId, match.productId)) {
    try {
      await setVariantInventoryCost({
        productId: match.productId,
        variantId: match.variantId,
        cost: 0,
      });
      actions.push("set inventory cost=0 (normal restock)");
    } catch (err: any) {
      warnings.push(`Inventory cost=0 failed: ${err?.message ?? err}`);
    }
  } else if (!setCostToZero) {
    actions.push("inventory cost left unchanged (manual-price restock)");
  }

  if (salePrice != null && !isAdminOnlyShopifyVariant(match.variantId, match.productId)) {
    await applyVariantSalePrice({
      productId: match.productId,
      variantId: match.variantId,
      salePrice,
      compareAtPrice,
    });
    actions.push(
      `set price=${salePrice.toFixed(2)}${
        compareAtPrice != null ? ` compareAt=${compareAtPrice.toFixed(2)}` : ""
      }`
    );
    try {
      const { lockOperatorRestockPrice } = await import("@/shopify/restock/operatorRestockPrice");
      const lock = await lockOperatorRestockPrice({
        gtin,
        variantId: match.variantId,
        salePrice,
        compareAtPrice,
      });
      if (lock.locked) {
        actions.push("locked operator restock price (convergence keeps it)");
      }
      warnings.push(...lock.warnings);
    } catch (err: any) {
      warnings.push(`Operator price lock failed: ${err?.message ?? err}`);
    }
  } else if (!dryRun && quantity > 0) {
    const { isPhysicalWarehouseLocation } = await import("@/shopify/inventory/locationConfig");
    if (!isPhysicalWarehouseLocation(locationId)) {
      actions.push(
        `Non-warehouse location (${locationName ?? locationId}) — warehouse pricing skipped`
      );
    } else {
      try {
        if (isAdminOnlyShopifyVariant(match.variantId, match.productId)) {
          actions.push("Admin-only Shopify product — liquidation pricing skipped");
        } else if (
          isInStockFixedPriceProduct({
            sku: match.sku,
            title: match.productTitle,
            productId: match.productId,
          }) ||
          isEssentialsShopifyVariant(match)
        ) {
          actions.push(
            "In-stock fixed-price product — liquidation pricing skipped (retail kept)"
          );
        } else {
          const { applyLiquidationSaleDisplay } = await import("@/shopify/restock/liquidationPricing");
          const liq = await applyLiquidationSaleDisplay({
            gtin,
            variant: match,
            // Product handle mirrors the KickDB slug for auto-created products;
            // variant title is the EU size. Enables pricing when KickDB has no GTIN.
            slug: match.productHandle,
            sizeEu: match.variantTitle,
          });
          if (liq.applied) {
            actions.push(
              `liquidation sale price=${liq.salePrice?.toFixed(2)} compareAt=${liq.referencePrice?.toFixed(2)}`
            );
            const refreshed = await getShopifyVariantDetail(match.variantId);
            if (refreshed) match = refreshed;
          }
          warnings.push(...liq.warnings);
        }
      } catch (err: any) {
        warnings.push(`Liquidation pricing failed: ${err?.message ?? err}`);
      }
    }
  }

  // Every scanned pair = "Livraison 48H" (smart collection on product
  // custom.physical_in_stock). Set it now, awaited, instead of relying on the
  // debounced mirror hook (lost on process exit). Idempotent.
  if (!dryRun && quantity > 0 && match.productId) {
    try {
      const { isPhysicalWarehouseLocation } = await import("@/shopify/inventory/locationConfig");
      if (isPhysicalWarehouseLocation(locationId)) {
        const { syncPhysicalInStockMetafieldForProduct } = await import(
          "@/shopify/inventory/physicalInStockMetafield"
        );
        const changes: string[] = [];
        await syncPhysicalInStockMetafieldForProduct(match.productId, changes, warnings);
        actions.push(...changes);
      }
    } catch (err: any) {
      warnings.push(`48h delivery category sync failed: ${err?.message ?? err}`);
    }
  }

  // Record in-hand listing so the sold-check cron can watch it.
  if (match.inventoryItemId && quantity > 0) {
    try {
      const resolved = await resolveProviderKeyForGtin(gtin);
      await upsertShopifyListingState({
        providerKey: resolved.providerKey,
        supplierVariantId: resolved.supplierVariantId,
        gtin,
        variantId: match.variantId,
        productId: match.productId,
        inventoryItemId: match.inventoryItemId,
        locationId,
        stock: quantity,
        status: "ACTIVE",
        source: "shopify-restock",
      });
      actions.push(`listing state ACTIVE recorded (${resolved.providerKey})`);
    } catch (err: any) {
      warnings.push(`Listing state record failed: ${err?.message ?? err}`);
    }
  }

  return {
    found: true,
    dryRun,
    gtin,
    ambiguous,
    variant: match,
    locationId,
    plannedStock: quantity,
    plannedSalePrice: salePrice,
    alreadyOnSale,
    actions,
    warnings,
  };
}
