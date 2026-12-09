import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { loadPhysicalMirrorStockByGtin } from "@/shopify/inventory/physicalAvailability";
import {
  adjustInventoryAtLocation,
  findShopifyVariantByGtin,
  getInventoryAvailableAtLocation,
  getShopifyVariantDetail,
  type ShopifyVariantDetail,
} from "@/shopify/restock/shopifyRestockInventory";
import { upsertLocationStockRow } from "@/shopify/inventory/locationMirror";
import { createProductFullFlow } from "@/shopify/restock/createProductFullFlow";
import { isEssentialsShopifyVariant } from "@/shopify/inventory/essentialsProduct";
import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";
import { syncPhysicalExpressAvailability } from "@/shopify/inventory/syncPhysicalExpressAvailability";
import { syncProductSoldes48hMetafield } from "@/shopify/inventory/productSoldes48hMetafield";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import {
  buildLiquidationReleaseData,
  isPhysicalLiquidationLockNote,
  physicalMirrorHasStock,
  releaseStaleLiquidationLocks,
  type StaleLiquidationSweepResult,
} from "@/shopify/inventory/staleLiquidationLocks";
import { reingestStoredStxProductForSupplierVariant } from "@/galaxus/kickdb/reingestStored";

/**
 * Phase 4 — convergence engine.
 *
 * Warehouse pricing on Shopify (physical stock):
 *   - compareAt = StockX Buy Now. Sell = Buy Now / 2 (0.50 CHF floor).
 *   - `custom.price_locked` + physical qty > 0 → leave that price. Do not write
 *     `calcPhysicalLiquidationSellPrice` (cost × 0.70) or a fresh Buy Now/2.
 *   - Physical qty 0 and the pair was a liquidation lock → clear price_locked,
 *     delivery_48h, soldes_48h, and set `calcShopifySellPrice` (compareAt cleared).
 *   - Decathlon offer lane is still Bussigny + Lab + COLD BIEN. Antica is a
 *     warehouse shelf for this price lock (physical qty) but not that feed.
 *   - Chemin (online) is the StockX dropship pool, not owned stock.
 *
 * After a paid web sale, post-sale passes afterWebSale — exit the lock only when
 * physical stock hits 0; partial sales keep the locked warehouse price.
 *
 * custom.delivery_48h (variant) drives the soldes-48h smart collection and
 * storefront 48h delivery UI. Set only with a REAL liquidation lock
 * (manualLock + liquidation-lane qty), never on quantity alone.
 * Liquidation qty = 0 clears the flag.
 */

import { resolvePhysicalRestockPricing } from "@/shopify/restock/physicalRestockPricing";
import {
  readShopifyDelivery48h,
  writeShopifyDelivery48h,
} from "@/shopify/restock/bussignyDeliveryMetafield";
import {
  readLiquidationExpressSurchargeChf,
  restoreStxExpressPriceMetafield,
  syncLiquidationExpressPriceMetafield,
} from "@/shopify/restock/liquidationExpressPrice";
import { gtinCandidates } from "@/shopify/restock/gtinNormalize";
import {
  isRestockFixedPriceNote,
  parseRestockFixedCompareAt,
} from "@/shopify/restock/operatorRestockPrice";
import {
  isJmoneyPriceLockNote,
  isJmoneyShopifyProduct,
  JMONEY_PRICE_LOCK_NOTE,
  LIQUIDATION_LOCATION_IDS,
  ONLINE_LOCATION,
} from "@/shopify/inventory/locationConfig";

const VARIANT_SALE_PRICE_MUTATION = /* GraphQL */ `
mutation ConvergeVariantPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price compareAtPrice }
    userErrors { field message }
  }
}
`;

const METAFIELD_SET_MUTATION = /* GraphQL */ `
mutation ConvergeSetMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id namespace key value }
    userErrors { field message }
  }
}
`;

const VARIANT_PRICE_LOCK_QUERY = /* GraphQL */ `
query ConvergePriceLock($id: ID!) {
  productVariant(id: $id) {
    id
    metafield(namespace: "custom", key: "price_locked") { value }
  }
}
`;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toNumber(x: unknown): number | null {
  if (x == null) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/**
 * Owned physical qty across the liquidation lane (Bussigny + Lab + COLD BIEN).
 * Kept as `getBussignyQtyForGtin` for callers; drives liquidation eligibility.
 * Padding-tolerant: STX `196…` must see mirror `0196…` / `00196…`.
 */
async function getBussignyQtyForGtin(gtin: string): Promise<number> {
  const candidates = gtinCandidates(gtin);
  if (candidates.length === 0) return 0;
  const rows = await prisma.$queryRaw<Array<{ available: number }>>`
    SELECT COALESCE(SUM(s."available"), 0)::int AS available
    FROM "public"."ShopifyVariantLocationStock" s
    WHERE s."gtin" = ANY(${candidates}::text[])
      AND s."locationId" = ANY(${LIQUIDATION_LOCATION_IDS}::text[])
      AND s."sourceType" = 'physical'
      AND s."available" > 0
  `;
  return Number(rows[0]?.available ?? 0);
}

/** Home / Chemin soldes lane (where web "sold from home" stock lives). */
async function getHomeQtyForGtin(gtin: string): Promise<number> {
  const homeId = ONLINE_LOCATION?.id;
  if (!homeId) return 0;
  const candidates = gtinCandidates(gtin);
  if (candidates.length === 0) return 0;
  const rows = await prisma.$queryRaw<Array<{ available: number }>>`
    SELECT COALESCE(SUM(s."available"), 0)::int AS available
    FROM "public"."ShopifyVariantLocationStock" s
    WHERE s."gtin" = ANY(${candidates}::text[])
      AND s."locationId" = ${homeId}
      AND s."available" > 0
  `;
  return Number(rows[0]?.available ?? 0);
}

async function syncBussignyDelivery48h(
  shopifyVariant: ShopifyVariantDetail | null,
  gtin: string,
  liquidationLockActive: boolean,
  changes: string[],
  warnings: string[],
  physicalQty = 0,
  forceWhileRestock = false
): Promise<void> {
  if (!shopifyVariant?.variantId) return;
  try {
    const laneQty = await getBussignyQtyForGtin(gtin);
    const held = Math.max(physicalQty, laneQty);
    // Flag only when the liquidation lock is real: qty alone must not mark a
    // pair as 48h/soldes when its price was never actually changed.
    // Any warehouse shelf counts (Bussigny, Antica, Lab, COLD BIEN).
    const want48h = liquidationLockActive && (held > 0 || forceWhileRestock);
    const has48h = await readShopifyDelivery48h(shopifyVariant.variantId);
    if (has48h !== want48h) {
      await writeShopifyDelivery48h(shopifyVariant.variantId, want48h);
      changes.push(
        `Shopify delivery_48h=${want48h ? "true" : "false"} (physical qty=${held}, lock=${liquidationLockActive ? "locked" : "none"})`
      );
    }
  } catch (err: any) {
    warnings.push(`Shopify delivery_48h failed: ${err?.message ?? err}`);
  }
}

async function readShopifyPriceLocked(variantId: string): Promise<boolean> {
  const { data, errors } = await shopifyGraphQL<{
    productVariant: { metafield: { value: string | null } | null } | null;
  }>(VARIANT_PRICE_LOCK_QUERY, { id: variantId });
  if (errors?.length) throw new Error(errors.map((e) => e.message).join("; "));
  const v = data?.productVariant?.metafield?.value;
  return String(v ?? "").toLowerCase() === "true";
}

async function writeShopifyVariantPrice(input: {
  productId: string;
  variantId: string;
  price: number;
  compareAtPrice: number | null;
}) {
  const { errors, data } = await shopifyGraphQL<{
    productVariantsBulkUpdate: { userErrors: Array<{ message: string }> };
  }>(VARIANT_SALE_PRICE_MUTATION, {
    productId: input.productId,
    variants: [
      {
        id: input.variantId,
        price: input.price.toFixed(2),
        compareAtPrice: input.compareAtPrice != null ? input.compareAtPrice.toFixed(2) : null,
      },
    ],
  });
  if (errors?.length) throw new Error(errors.map((e) => e.message).join("; "));
  const ue = data?.productVariantsBulkUpdate?.userErrors ?? [];
  if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
}

async function writeShopifyPriceLocked(variantId: string, locked: boolean): Promise<void> {
  // productVariant is the OWNER of custom.price_locked metafields in this
  // codebase (see Python `set_variant_price_locked`).
  const { errors, data } = await shopifyGraphQL<{
    metafieldsSet: { userErrors: Array<{ message: string }> };
  }>(METAFIELD_SET_MUTATION, {
    metafields: [
      {
        ownerId: variantId,
        namespace: "custom",
        key: "price_locked",
        type: "boolean",
        value: locked ? "true" : "false",
      },
    ],
  });
  if (errors?.length) throw new Error(errors.map((e) => e.message).join("; "));
  const ue = data?.metafieldsSet?.userErrors ?? [];
  if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
}

export type ConvergeVariantResult = {
  gtin: string;
  /** Total physical qty across all warehouse locations (mirror). */
  physicalQty: number;
  /** Bussigny-only qty — drives delivery_48h. */
  bussignyQty: number;
  /** Chemin / home qty — drives soldes pricing on web. */
  homeQty: number;
  desired: "liquidation" | "dropship";
  changed: boolean;
  changes: string[];
  warnings: string[];
  error?: string;
};

export type ConvergeVariantOptions = {
  /** Repair/cron override — always target dropship regardless of lane stock. */
  forceDropship?: boolean;
  /**
   * Paid Shopify web sale just ran — exit liquidation only when liquidation-lane
   * stock is 0; keep liquidation pricing when units remain in Bussigny/Lab/COLD.
   */
  afterWebSale?: boolean;
  /**
   * Scan restock into a liquidation-lane location just completed — keep/set
   * liquidation (price, manualLock, delivery_48h) even when the
   * mirror or DB lock was not pre-existing. Prevents post-scan revert to dropship.
   */
  postPhysicalRestock?: boolean;
  /** Exact sold Shopify variant id; bypasses ambiguous GTIN lookup. */
  preferredVariantId?: string | null;
};

function resolveDesiredListingMode(input: {
  isEssentials: boolean;
  liquidationLaneQty: number;
  manualLock: boolean;
  postPhysicalRestock: boolean;
  forceDropship: boolean;
  afterWebSale: boolean;
  looksLikeLiquidationPrice: boolean;
}): "liquidation" | "dropship" {
  if (input.forceDropship && !input.afterWebSale) return "dropship";
  if (input.isEssentials) return "dropship";

  // Fresh scan into Bussigny/Lab/COLD — mirror may lag behind Shopify write.
  if (input.postPhysicalRestock) return "liquidation";

  const liquidationLaneStock = input.liquidationLaneQty > 0;
  const liquidationSignals = input.manualLock || input.looksLikeLiquidationPrice;

  if (liquidationLaneStock && liquidationSignals) return "liquidation";
  return "dropship";
}

/** SOLDES INVARIANT: owned warehouse stock must not share checkout with Chemin dropship qty. */
async function zeroCheminOnlineStock(
  shopifyVariant: ShopifyVariantDetail | null,
  gtin: string,
  changes: string[],
  warnings: string[]
): Promise<void> {
  const onlineLoc = ONLINE_LOCATION;
  const inventoryItemId = shopifyVariant?.inventoryItemId;
  if (!onlineLoc?.id || !inventoryItemId) return;

  try {
    const onlineAvailable =
      (await getInventoryAvailableAtLocation({
        inventoryItemId,
        locationId: onlineLoc.id,
      })) ?? 0;
    if (onlineAvailable <= 0) return;

    await adjustInventoryAtLocation({
      inventoryItemId,
      locationId: onlineLoc.id,
      delta: -onlineAvailable,
      idempotencyKey: `converge-zero-online:${inventoryItemId}:${onlineAvailable}`,
      reason: "correction",
      referenceDocumentUri: `gid://resell-lausanne/Convergence/${gtin}`,
    });
    changes.push(`Chemin online zeroed: was ${onlineAvailable} → 0`);

    try {
      await upsertLocationStockRow(onlineLoc, {
        shopifyVariantId: shopifyVariant!.variantId,
        inventoryItemId,
        sku: shopifyVariant!.sku,
        gtin,
        available: 0,
      });
    } catch (mirrorErr: any) {
      warnings.push(`Chemin mirror zero failed: ${mirrorErr?.message ?? mirrorErr}`);
    }
  } catch (err: any) {
    warnings.push(`Chemin online zero failed: ${err?.message ?? err}`);
  }
}

/**
 * Converge a single GTIN. Reads mirror + DB + Shopify; applies only diffs.
 *
 *  - Safe to call from cron, order webhook, or marketplace sale hook.
 *  - Never touches variants without an STX SupplierVariant row (nothing to
 *    lock/unlock in the DB). Those flow through the mirror-only resolver path
 *    for qty; price is whatever Shopify has.
 */
export async function convergeVariant(
  gtin: string,
  options: ConvergeVariantOptions = {}
): Promise<ConvergeVariantResult> {
  const changes: string[] = [];
  const warnings: string[] = [];
  const cleanGtin = String(gtin ?? "").trim();
  if (!cleanGtin) {
    return {
      gtin: "",
      physicalQty: 0,
      bussignyQty: 0,
      homeQty: 0,
      desired: "dropship",
      changed: false,
      changes: [],
      warnings: [],
      error: "empty gtin",
    };
  }

  const gtinLookup = gtinCandidates(cleanGtin);
  const physicalMap = await loadPhysicalMirrorStockByGtin([cleanGtin]);
  const physical = physicalMap.get(cleanGtin);
  const physicalQty = physical?.qty ?? 0;
  const bussignyQty = await getBussignyQtyForGtin(cleanGtin);
  const homeQty = await getHomeQtyForGtin(cleanGtin);

  const stxRow = await prisma.supplierVariant.findFirst({
    where: {
      gtin: { in: gtinLookup.length > 0 ? gtinLookup : [cleanGtin] },
      supplierVariantId: { startsWith: "stx_" },
    },
    select: {
      id: true,
      supplierVariantId: true,
      price: true,
      manualLock: true,
      manualPrice: true,
      manualStock: true,
      manualNote: true,
      lastSyncAt: true,
    },
  });

  let shopifyVariant: ShopifyVariantDetail | null = null;
  const preferredVariantId = String(options.preferredVariantId ?? "").trim();
  try {
    if (preferredVariantId) {
      shopifyVariant = await getShopifyVariantDetail(preferredVariantId);
      if (!shopifyVariant) {
        warnings.push(`preferred variant not found: ${preferredVariantId}`);
      }
    } else {
      const { match, ambiguous } = await findShopifyVariantByGtin(cleanGtin);
      if (ambiguous) warnings.push("multiple Shopify variants share this GTIN — using first match");
      shopifyVariant = match;
    }
  } catch (err: any) {
    warnings.push(`Shopify variant lookup failed: ${err?.message ?? err}`);
  }

  const isEssentials = isEssentialsShopifyVariant(shopifyVariant);
  const fixedPriceRule = resolveInStockFixedPrice({
    sku: shopifyVariant?.sku ?? null,
    title: shopifyVariant?.productTitle ?? null,
    productId: shopifyVariant?.productId ?? null,
  });

  if (isEssentials && bussignyQty > 0) {
    warnings.push("Essentials product — liquidation skipped (Bussigny stock kept at manual price)");
  }

  // A fixed-price lane (registry or `in-stock:fixed-price` lock) only prices
  // units we hold. Shelf empty and no manual units claimed → the lane is sold
  // out: lift the lock and go back to automatic StockX pricing instead of
  // selling StockX asks at the fixed price. An empty mirror never counts as sold.
  const fixedStockNote = /in-stock:fixed-price/i.test(String(stxRow?.manualNote ?? ""));
  const dbManualStock = stxRow?.manualStock ?? null;
  let fixedLaneSoldOut = false;
  if (
    (fixedPriceRule || fixedStockNote) &&
    physicalQty <= 0 &&
    !(dbManualStock != null && dbManualStock > 0)
  ) {
    try {
      fixedLaneSoldOut = await physicalMirrorHasStock();
    } catch (err: any) {
      warnings.push(`physical mirror check failed: ${err?.message ?? err}`);
    }
    if (!fixedLaneSoldOut) {
      warnings.push("physical mirror empty/unreadable — fixed-price lock kept");
    }
  }

  if (fixedLaneSoldOut && fixedPriceRule && shopifyVariant?.variantId) {
    const expressSync = await syncPhysicalExpressAvailability({
      variantId: shopifyVariant.variantId,
      physicalQty: 0,
      fixedPriceRule,
      sku: shopifyVariant.sku,
      title: shopifyVariant.productTitle,
      productId: shopifyVariant.productId,
    });
    changes.push(...expressSync.changes);
    warnings.push(...expressSync.warnings);
    warnings.push(`${fixedPriceRule.label} — physical=0, fixed price released to dropship`);
  }

  // Fixed-price warehouse lanes (Essentials / Bape / AP×Travis / Supreme boxers):
  // - never StockX liquidation / never auto-reprice to soldes
  // - never delivery_48h (soldes-48h collection) — express_available only
  // - enforce fixed sell + clear compareAt if a past soldes pass left them wrong
  if (fixedPriceRule && !fixedLaneSoldOut && shopifyVariant?.variantId && shopifyVariant.productId) {
    const registrySell = fixedPriceRule.sellChf ?? null;
    const note = String(stxRow?.manualNote ?? "");
    const isSoldesLock =
      Boolean(stxRow?.manualLock) &&
      (/phase4:liquidation/i.test(note) || /restock:liquidation/i.test(note));
    const wantNote = `in-stock:fixed-price ${fixedPriceRule.label}`;

    // Registry is the floor for most lanes. Boxers are a hard target (always 49) —
    // stray STX sizes at 149 must not stick via max(). Other lanes keep the highest
    // existing non-soldes retail (Bape 89, FOG 129) so we never cut shelf price.
    const dbSell = toNumber(stxRow?.manualPrice);
    const shopifySell = toNumber(shopifyVariant.price);
    const currentCompareAt = toNumber(shopifyVariant.compareAtPrice);
    const onSoldesDisplay =
      currentCompareAt != null &&
      currentCompareAt > 0 &&
      shopifySell != null &&
      currentCompareAt > shopifySell;
    const hardTarget =
      Boolean(fixedPriceRule.hardSell) ||
      /boxer/i.test(fixedPriceRule.label) ||
      /Essential Hoodie/i.test(fixedPriceRule.label);
    let sell = registrySell;
    if (registrySell != null && registrySell > 0) {
      if (hardTarget) {
        sell = registrySell;
      } else {
        const candidates = [registrySell];
        if (dbSell != null && dbSell >= registrySell) candidates.push(dbSell);
        if (!onSoldesDisplay && shopifySell != null && shopifySell >= registrySell) {
          candidates.push(shopifySell);
        }
        sell = Math.max(...candidates);
      }
    }

    // Shopify shelf is `sell`. Galaxus invoice is separate so the job cannot
    // copy the 129 shelf price back over a 69 wholesale lock.
    const galaxusExVat =
      fixedPriceRule.galaxusExVatChf != null && fixedPriceRule.galaxusExVatChf > 0
        ? fixedPriceRule.galaxusExVatChf
        : sell;
    if (stxRow && galaxusExVat != null && galaxusExVat > 0) {
      const needDbUpdate =
        isSoldesLock ||
        !stxRow.manualLock ||
        toNumber(stxRow.manualPrice) !== galaxusExVat ||
        String(stxRow.manualNote ?? "") !== wantNote;
      if (needDbUpdate) {
        await prisma.supplierVariant.update({
          where: { id: stxRow.id },
          data: {
            manualLock: true,
            manualPrice: galaxusExVat,
            manualStock: null,
            manualUpdatedAt: new Date(),
            manualNote: wantNote,
          },
        });
        changes.push(
          isSoldesLock
            ? `soldes lock → ${wantNote} galaxus=${galaxusExVat.toFixed(2)}`
            : `DB fixed-price lock galaxusExVat=${galaxusExVat.toFixed(2)}`
        );
      }
    }

    if (sell != null && sell > 0) {
      const currentPrice = shopifySell;
      const priceDiffers = currentPrice == null || Math.abs(currentPrice - sell) > 0.005;
      const needsClearCompare = onSoldesDisplay || (currentCompareAt != null && currentCompareAt > 0);
      if (priceDiffers || needsClearCompare) {
        try {
          await writeShopifyVariantPrice({
            productId: shopifyVariant.productId,
            variantId: shopifyVariant.variantId,
            price: sell,
            compareAtPrice: null,
          });
          changes.push(
            `Shopify fixed price=${sell.toFixed(2)}${needsClearCompare ? " compareAt cleared" : ""} (${fixedPriceRule.label})`
          );
        } catch (err: any) {
          warnings.push(`Shopify fixed price write failed: ${err?.message ?? err}`);
        }
      }
      try {
        const isLocked = await readShopifyPriceLocked(shopifyVariant.variantId);
        if (!isLocked) {
          await writeShopifyPriceLocked(shopifyVariant.variantId, true);
          changes.push("Shopify price_locked=true (fixed-price)");
        }
      } catch (err: any) {
        warnings.push(`Shopify fixed price_locked failed: ${err?.message ?? err}`);
      }
    }

    const expressSync = await syncPhysicalExpressAvailability({
      variantId: shopifyVariant.variantId,
      physicalQty,
      fixedPriceRule,
      sku: shopifyVariant.sku,
      title: shopifyVariant.productTitle,
      productId: shopifyVariant.productId,
    });
    changes.push(...expressSync.changes);
    warnings.push(...expressSync.warnings);
    if (physicalQty <= 0) {
      warnings.push(
        `${fixedPriceRule.label} — physical=0, express/48h off, normal price kept`
      );
    }
    // Reprice off soldes: compare-at is gone. Drop the SALES metafield too.
    await syncProductSoldes48hMetafield(shopifyVariant.productId, changes, warnings);
    return {
      gtin: cleanGtin,
      physicalQty,
      bussignyQty,
      homeQty,
      desired: "dropship",
      changed: changes.length > 0,
      changes,
      warnings,
    };
  }

  if (isAdminOnlyShopifyVariant(shopifyVariant?.variantId, shopifyVariant?.productId)) {
    warnings.push(
      "Admin-only Shopify product — automation skips price, express, delivery, soldes (inventory mirror only)"
    );
    return {
      gtin: cleanGtin,
      physicalQty,
      bussignyQty,
      homeQty,
      desired: "dropship",
      changed: false,
      changes,
      warnings,
    };
  }

  // Money Kickz / jmoney fixed retail: never enter soldes STX−30% lane, even if a
  // unit sits in Bussigny. Preserve Shopify sell + price_locked; clear false soldes flags.
  const jmoneyTagged = isJmoneyShopifyProduct(shopifyVariant?.productTags);
  const jmoneyNote = isJmoneyPriceLockNote(stxRow?.manualNote);
  if (
    (jmoneyTagged || jmoneyNote || (fixedStockNote && !fixedLaneSoldOut)) &&
    shopifyVariant?.variantId &&
    shopifyVariant.productId &&
    !fixedPriceRule
  ) {
    const shopifySell = toNumber(shopifyVariant.price);
    const dbSell = toNumber(stxRow?.manualPrice);
    // Tagged jmoney products: Shopify shelf is source of truth (past soldes often
    // left a stale STX−30% manualPrice). DB note locks prefer manualPrice.
    const retail =
      jmoneyTagged && shopifySell != null && shopifySell > 0
        ? shopifySell
        : dbSell != null && dbSell > 0
          ? dbSell
          : shopifySell != null && shopifySell > 0
            ? shopifySell
            : dbSell;
    const keepNote = fixedStockNote
      ? String(stxRow?.manualNote ?? "in-stock:fixed-price")
      : JMONEY_PRICE_LOCK_NOTE;

    if (stxRow && retail != null && retail > 0) {
      const needDbUpdate =
        !stxRow.manualLock ||
        toNumber(stxRow.manualPrice) !== retail ||
        String(stxRow.manualNote ?? "") !== keepNote;
      if (needDbUpdate) {
        await prisma.supplierVariant.update({
          where: { id: stxRow.id },
          data: {
            manualLock: true,
            manualPrice: retail,
            manualUpdatedAt: new Date(),
            manualNote: keepNote,
          },
        });
        changes.push(`DB retail lock restored manualPrice=${retail.toFixed(2)}`);
      }
    }

    if (retail != null && retail > 0) {
      const currentPrice = toNumber(shopifyVariant.price);
      const currentCompareAt = toNumber(shopifyVariant.compareAtPrice);
      const priceDiffers = currentPrice == null || Math.abs(currentPrice - retail) > 0.005;
      const needsClearCompare = currentCompareAt != null && currentCompareAt > 0;
      if (priceDiffers || needsClearCompare) {
        try {
          await writeShopifyVariantPrice({
            productId: shopifyVariant.productId,
            variantId: shopifyVariant.variantId,
            price: retail,
            compareAtPrice: null,
          });
          changes.push(
            `Shopify retail price=${retail.toFixed(2)}${needsClearCompare ? " compareAt cleared" : ""}`
          );
        } catch (err: any) {
          warnings.push(`Shopify retail price write failed: ${err?.message ?? err}`);
        }
      }
    }

    try {
      const isLocked = await readShopifyPriceLocked(shopifyVariant.variantId);
      if (!isLocked) {
        await writeShopifyPriceLocked(shopifyVariant.variantId, true);
        changes.push("Shopify price_locked=true (retail preserve)");
      }
    } catch (err: any) {
      warnings.push(`Shopify retail lock failed: ${err?.message ?? err}`);
    }

    // Never keep soldes-48h on fixed retail stock.
    await syncBussignyDelivery48h(shopifyVariant, cleanGtin, false, changes, warnings);
    await syncProductSoldes48hMetafield(shopifyVariant.productId, changes, warnings);

    return {
      gtin: cleanGtin,
      physicalQty,
      bussignyQty,
      homeQty,
      desired: "dropship",
      changed: changes.length > 0,
      changes,
      warnings,
    };
  }

  if (!stxRow && !shopifyVariant) {
    return {
      gtin: cleanGtin,
      physicalQty,
      bussignyQty,
      homeQty,
      desired: "dropship",
      changed: false,
      changes,
      warnings,
    };
  }

  const pricing = await resolvePhysicalRestockPricing(cleanGtin);
  const referencePrice = pricing.compareAt;
  const liqPrice = pricing.sellPrice;
  const siteSellPrice =
    pricing.siteSellPrice != null && pricing.siteSellPrice > 0 ? pricing.siteSellPrice : null;
  const hasLiquidationPricing =
    referencePrice != null &&
    referencePrice > 0 &&
    liqPrice != null &&
    liqPrice > 0;

  const currentShopifyPrice = toNumber(shopifyVariant?.price);
  const looksLikeLiquidationPrice =
    hasLiquidationPricing &&
    currentShopifyPrice != null &&
    liqPrice != null &&
    currentShopifyPrice <= liqPrice + 0.01;

  // Chemin (ONLINE_LOCATION) is the StockX dropship pool — never triggers liquidation.
  // Liquidation-lane stock (Bussigny/Lab/COLD) with a lock or sale price keeps soldes.
  const desired = resolveDesiredListingMode({
    isEssentials,
    liquidationLaneQty: bussignyQty,
    manualLock: Boolean(stxRow?.manualLock),
    postPhysicalRestock: Boolean(options.postPhysicalRestock),
    forceDropship: Boolean(options.forceDropship),
    afterWebSale: Boolean(options.afterWebSale),
    looksLikeLiquidationPrice,
  });

  let preserveLockedPhysicalPrice = false;

  if (desired === "liquidation") {
    const lockNote = String(stxRow?.manualNote ?? "");
    const operatorFixed = isRestockFixedPriceNote(lockNote);
    const operatorSell = toNumber(stxRow?.manualPrice);
    const operatorCompare = parseRestockFixedCompareAt(lockNote);
    const useOperatorPrice = operatorFixed && operatorSell != null && operatorSell > 0;
    const targetSell = useOperatorPrice ? operatorSell : liqPrice;
    // Operator-fixed price: compareAt only when the operator typed one (> sell). Never the StockX reference.
    const targetCompare = useOperatorPrice
      ? operatorCompare != null && operatorCompare > operatorSell!
        ? operatorCompare
        : null
      : referencePrice;
    const hasTargetPricing =
      targetSell != null &&
      targetSell > 0 &&
      (useOperatorPrice || hasLiquidationPricing);

    if (!hasTargetPricing && !useOperatorPrice) {
      warnings.push(`no StockX liquidation pricing (${pricing.source})`);
    }

    let shopifyLocked = false;
    if (!useOperatorPrice && shopifyVariant?.variantId) {
      try {
        shopifyLocked = await readShopifyPriceLocked(shopifyVariant.variantId);
      } catch (err: any) {
        warnings.push(`Shopify price_locked read failed: ${err?.message ?? err}`);
      }
    }
    // Locked warehouse price stays until the physical unit is gone. Do not
    // replace it with cost×0.70 or a freshly computed Buy Now/2.
    const leaveLockedPrice =
      shopifyLocked &&
      (physicalQty > 0 || bussignyQty > 0 || Boolean(options.postPhysicalRestock));

    if (leaveLockedPrice) {
      preserveLockedPhysicalPrice = true;
      changes.push("Shopify price left locked (physical liquidation price_locked)");
    } else if (hasTargetPricing) {
      // DB side: manualLock=true + manualPrice. Operator restock:fixed-price
      // keeps the typed sell; formula writes Buy Now / 2.
      if (stxRow) {
        const keepNote = useOperatorPrice
          ? lockNote
          : `phase4:liquidation home=${homeQty} bussigny=${bussignyQty}`;
        const needDbUpdate =
          !stxRow.manualLock ||
          toNumber(stxRow.manualPrice) !== targetSell ||
          stxRow.manualStock !== null ||
          String(stxRow.manualNote ?? "") !== keepNote;
        if (needDbUpdate) {
          await prisma.supplierVariant.update({
            where: { id: stxRow.id },
            data: {
              manualLock: true,
              manualPrice: targetSell,
              manualStock: null,
              manualUpdatedAt: new Date(),
              manualNote: keepNote,
            },
          });
          changes.push(`DB manualLock=true, manualPrice=${targetSell!.toFixed(2)}`);
        }
      }

      // Shopify side: price / compareAt + metafield lock.
      if (shopifyVariant?.variantId && shopifyVariant.productId) {
        const currentPrice = toNumber(shopifyVariant.price);
        const currentCompareAt = toNumber(shopifyVariant.compareAtPrice);
        const priceDiffers = currentPrice == null || Math.abs(currentPrice - targetSell!) > 0.005;
        const compareDiffers =
          targetCompare == null
            ? useOperatorPrice && currentCompareAt != null
            : currentCompareAt == null || Math.abs(currentCompareAt - targetCompare) > 0.005;
        if (priceDiffers || compareDiffers) {
          try {
            await writeShopifyVariantPrice({
              productId: shopifyVariant.productId,
              variantId: shopifyVariant.variantId,
              price: targetSell!,
              compareAtPrice: targetCompare,
            });
            changes.push(
              `Shopify price=${targetSell!.toFixed(2)}${
                targetCompare != null ? ` compareAt=${targetCompare.toFixed(2)}` : ""
              }${useOperatorPrice ? " (operator restock)" : ""}`
            );
          } catch (err: any) {
            warnings.push(`Shopify price write failed: ${err?.message ?? err}`);
          }
        }
        try {
          const isLocked = await readShopifyPriceLocked(shopifyVariant.variantId);
          if (!isLocked) {
            await writeShopifyPriceLocked(shopifyVariant.variantId, true);
            changes.push("Shopify price_locked=true");
          }
        } catch (err: any) {
          warnings.push(`Shopify metafield read/write failed: ${err?.message ?? err}`);
        }

        try {
          const expressSync = await syncLiquidationExpressPriceMetafield({
            variantId: shopifyVariant.variantId,
            liquidationPriceChf: targetSell!,
          });
          if (expressSync.changed) {
            changes.push(
              `Shopify express_price=${expressSync.expressPrice.toFixed(2)} (liq+${readLiquidationExpressSurchargeChf()} CHF)`
            );
          }
        } catch (err: any) {
          warnings.push(`Shopify express_price failed: ${err?.message ?? err}`);
        }
      }
    }

    await zeroCheminOnlineStock(shopifyVariant, cleanGtin, changes, warnings);
  } else {
    if (options.postPhysicalRestock) {
      warnings.push(
        "postPhysicalRestock set but desired=dropship — skipping dropship revert (unexpected)"
      );
    } else {
    // Physical qty 0 → clear the warehouse lock and restore calcShopifySellPrice.
    // Antica is outside the Decathlon lane; a remaining unit there still keeps the lock.
    // Never wipe operator Galaxus liquidation notes (e.g. mq2-liquidation) — those are feed prices, not warehouse soldes.
    const note = String(stxRow?.manualNote ?? "");
    const preserveGalaxusLiquidation = /mq2-liquidation/i.test(note) || /galaxus-liquidation/i.test(note);
    // JMoney / Money Kickz fixed retail — never clear on Bussigny=0 / web sale.
    const preserveJmoneyLock = isJmoneyPriceLockNote(note);
    // Essentials / Bape / boxers / AP×Travis warehouse retail.
    // Sold-out fixed lane (shelf empty, no manual units) is released like a liquidation lock.
    const preserveFixedStockLock = /in-stock:fixed-price/i.test(note) && !fixedLaneSoldOut;
    const preserveManualLock =
      preserveGalaxusLiquidation || preserveJmoneyLock || preserveFixedStockLock;
    const hadDbLiquidation = Boolean(stxRow?.manualLock);
    let shopifyLocked = false;
    if (shopifyVariant?.variantId) {
      try {
        shopifyLocked = await readShopifyPriceLocked(shopifyVariant.variantId);
      } catch (err: any) {
        warnings.push(`Shopify price_locked read failed: ${err?.message ?? err}`);
      }
    }
    const keepPhysicalPriceLock =
      physicalQty > 0 &&
      !preserveJmoneyLock &&
      !preserveFixedStockLock &&
      (shopifyLocked || isPhysicalLiquidationLockNote(note));
    if (keepPhysicalPriceLock) {
      preserveLockedPhysicalPrice = true;
      changes.push("Shopify price left locked (physical stock > 0, price_locked)");
      if (shopifyVariant?.variantId && !shopifyLocked) {
        try {
          await writeShopifyPriceLocked(shopifyVariant.variantId, true);
          changes.push("Shopify price_locked=true (physical stock remains)");
        } catch (err: any) {
          warnings.push(`Shopify price_locked write failed: ${err?.message ?? err}`);
        }
      }
    } else if (
      stxRow &&
      !preserveManualLock &&
      (hadDbLiquidation || stxRow.manualPrice !== null || stxRow.manualStock !== null)
    ) {
      const releaseData = buildLiquidationReleaseData({
        lastSyncAt: stxRow.lastSyncAt ?? null,
        note: "phase4:dropship (bussigny=0)",
      });
      await prisma.supplierVariant.update({
        where: { id: stxRow.id },
        data: releaseData,
      });
      changes.push(
        "stock" in releaseData
          ? "DB manualLock=false, cleared manual overrides, stock=0 (STX data stale until next sync)"
          : "DB manualLock=false, cleared manual overrides"
      );
      // While locked, the STX bulk sync skipped this row, so its stock/price are whatever
      // the lock left (often 0). Re-apply the stored StockX payload now instead of waiting
      // hours for the next wave: the size is sellable again as soon as the pair is gone.
      const reingest = await reingestStoredStxProductForSupplierVariant(stxRow.supplierVariantId);
      if (reingest.ok) changes.push(`STX live values restored from stored payload (${reingest.touched} sizes)`);
      else warnings.push(`STX restore after lock release failed: ${reingest.error}`);
    } else if (stxRow && preserveGalaxusLiquidation) {
      warnings.push(`preserved Galaxus liquidation lock (${note || "named"})`);
    } else if (stxRow && preserveJmoneyLock) {
      warnings.push(`preserved JMoney Kickz price lock (${note || "named"})`);
    } else if (stxRow && preserveFixedStockLock) {
      warnings.push(`preserved in-stock fixed-price lock (${note || "named"})`);
    }

    if (!keepPhysicalPriceLock && shopifyVariant?.variantId && shopifyVariant.productId) {
      try {
        const isLocked = shopifyLocked;

        // Keep JMoney Kickz / in-stock fixed retail through post-sale / dropship converge.
        if (preserveJmoneyLock || preserveFixedStockLock || (isLocked && preserveManualLock)) {
          if (!isLocked) {
            await writeShopifyPriceLocked(shopifyVariant.variantId, true);
            changes.push("Shopify price_locked=true (fixed retail preserve)");
          } else {
            changes.push("Shopify price_locked preserved (fixed retail)");
          }
        } else {
        const currentPrice = toNumber(shopifyVariant.price);
        const currentCompareAt = toNumber(shopifyVariant.compareAtPrice);
        const dropshipPrice = siteSellPrice;
        const looksLikeLiquidation =
          currentPrice != null &&
          currentCompareAt != null &&
          currentCompareAt > currentPrice * 1.15;
        const matchesLiquidationPrice =
          hasLiquidationPricing &&
          liqPrice != null &&
          currentPrice != null &&
          currentPrice <= liqPrice + 0.01;
        const staleCompareAtAfterSale =
          (Boolean(options.forceDropship) || Boolean(options.afterWebSale)) &&
          currentCompareAt != null &&
          currentCompareAt > 0;
        const pricedBelowMarket =
          dropshipPrice != null &&
          currentPrice != null &&
          currentPrice < dropshipPrice - 0.01;
        const exitingLiquidationLaneAfterSale =
          Boolean(options.afterWebSale) && bussignyQty === 0;

        const needsPriceRevert =
          hadDbLiquidation ||
          isLocked ||
          looksLikeLiquidation ||
          matchesLiquidationPrice ||
          staleCompareAtAfterSale ||
          pricedBelowMarket ||
          (exitingLiquidationLaneAfterSale &&
            dropshipPrice != null &&
            currentPrice != null &&
            Math.abs(currentPrice - dropshipPrice) > 0.005);

        if (isLocked) {
          await writeShopifyPriceLocked(shopifyVariant.variantId, false);
          changes.push("Shopify price_locked=false");
        }

        // Sold / physical qty 0: unlock + normal site price (calcShopifySellPrice),
        // compareAt cleared. Same shelf outcome as a liquidation pair leaving soldes.
        if (exitingLiquidationLaneAfterSale && dropshipPrice != null && needsPriceRevert) {
          const priceDiffers =
            currentPrice == null || Math.abs(currentPrice - dropshipPrice) > 0.005;
          const compareStillSet = currentCompareAt != null && currentCompareAt > 0;
          if (priceDiffers || compareStillSet || isLocked) {
            try {
              await writeShopifyVariantPrice({
                productId: shopifyVariant.productId,
                variantId: shopifyVariant.variantId,
                price: dropshipPrice,
                compareAtPrice: null,
              });
              changes.push(
                `Shopify reverted to site price=${dropshipPrice.toFixed(2)} (calcShopifySellPrice), compareAt cleared`
              );
            } catch (err: any) {
              warnings.push(`liquidation exit site price failed: ${err?.message ?? err}`);
            }
          }
        } else if (exitingLiquidationLaneAfterSale) {
          if (needsPriceRevert) {
            const compareStillSet = currentCompareAt != null && currentCompareAt > 0;
            if (compareStillSet && currentPrice != null && currentPrice > 0) {
              try {
                await writeShopifyVariantPrice({
                  productId: shopifyVariant.productId,
                  variantId: shopifyVariant.variantId,
                  price: currentPrice,
                  compareAtPrice: null,
                });
                changes.push(
                  "liquidation exit — compareAt cleared (sale badge); price/stock deferred to post-sale KickDB upsert"
                );
              } catch (err: any) {
                warnings.push(
                  `liquidation exit compareAt clear failed: ${err?.message ?? err}`
                );
                changes.push(
                  "liquidation exit — price/stock deferred to post-sale KickDB upsert"
                );
              }
            } else {
              changes.push(
                "liquidation exit — price/stock deferred to post-sale KickDB upsert"
              );
            }
          }
        } else if (needsPriceRevert && dropshipPrice != null) {
          const priceDiffers =
            currentPrice == null || Math.abs(currentPrice - dropshipPrice) > 0.005;
          const compareStillSet = currentCompareAt != null && currentCompareAt > 0;
          if (priceDiffers || compareStillSet || isLocked) {
            await writeShopifyVariantPrice({
              productId: shopifyVariant.productId,
              variantId: shopifyVariant.variantId,
              price: dropshipPrice,
              compareAtPrice: null,
            });
            changes.push(
              `Shopify reverted to site price=${dropshipPrice.toFixed(2)} (calcShopifySellPrice), compareAt cleared`
            );
          }
        } else if (needsPriceRevert) {
          const refresh = await createProductFullFlow(cleanGtin);
          if (refresh.ok === false) {
            warnings.push(`createProductFullFlow failed: ${refresh.error ?? "unknown"}`);
          } else {
            changes.push("Shopify unlocked + product refreshed via main.py");
            // Some legacy products keep a stale compareAt after main.py update.
            // Ensure dropship state never leaves a sale compareAt marker behind.
            const refreshed = await getShopifyVariantDetail(shopifyVariant.variantId);
            const refreshedPrice = toNumber(refreshed?.price);
            const refreshedCompareAt = toNumber(refreshed?.compareAtPrice);
            if (refreshedPrice != null && refreshedCompareAt != null && refreshedCompareAt > 0) {
              await writeShopifyVariantPrice({
                productId: shopifyVariant.productId,
                variantId: shopifyVariant.variantId,
                price: refreshedPrice,
                compareAtPrice: null,
              });
              changes.push("Shopify compareAt cleared after main.py refresh");
            }
          }
        }

        if (hadDbLiquidation) {
          try {
            const restored = await restoreStxExpressPriceMetafield({
              gtin: cleanGtin,
              variantId: shopifyVariant.variantId,
            });
            if (restored.changed && restored.expressPrice != null) {
              changes.push(
                `Shopify express_price restored=${restored.expressPrice.toFixed(2)} (stx)`
              );
            }
          } catch (err: any) {
            warnings.push(`Shopify express_price restore failed: ${err?.message ?? err}`);
          }
        }
        } // end else (!preserveJmoneyLock)
      } catch (err: any) {
        warnings.push(`Shopify unlock/revert failed: ${err?.message ?? err}`);
      }
    }
    }
  }

  // 48h stays while the warehouse lock is real (lane stock, or any physical
  // shelf including Antica). Physical qty 0 clears delivery_48h; soldes_48h
  // follows once compare-at is gone.
  const liquidationLockActive = desired === "liquidation" || preserveLockedPhysicalPrice;
  await syncBussignyDelivery48h(
    shopifyVariant,
    cleanGtin,
    liquidationLockActive,
    changes,
    warnings,
    physicalQty,
    Boolean(options.postPhysicalRestock) && desired === "liquidation"
  );

  // Exact variant only: physical inventory enables express; every other size
  // clears it. Do not let a product's StockX express lane mark sibling sizes.
  if (shopifyVariant?.variantId) {
    const expressSync = await syncPhysicalExpressAvailability({
      variantId: shopifyVariant.variantId,
      physicalQty,
      sku: shopifyVariant.sku,
      title: shopifyVariant.productTitle,
      productId: shopifyVariant.productId,
    });
    changes.push(...expressSync.changes);
    warnings.push(...expressSync.warnings);
  }

  // SALES badge follows a live warehouse reduction. Reprice (compare-at
  // cleared or no longer above price) turns custom.soldes_48h off.
  if (shopifyVariant?.productId) {
    await syncProductSoldes48hMetafield(shopifyVariant.productId, changes, warnings);
  }

  return {
    gtin: cleanGtin,
    physicalQty,
    bussignyQty,
    homeQty,
    desired,
    changed: changes.length > 0,
    changes,
    warnings,
  };
}

export type ConvergeAllResult = {
  ok: boolean;
  scanned: number;
  changed: number;
  errors: number;
  ms: number;
  sample: ConvergeVariantResult[];
  staleLiquidationSweep?: StaleLiquidationSweepResult | { error: string };
};

/**
 * Batch convergence run:
 *  - liquidation candidates: Bussigny physical qty > 0 (Chemin = dropship pool, never a candidate)
 *  - dropship candidates   : STX rows still locked, or recent Bussigny→0 transitions
 *
 * `sample` returns the first N results with a change; useful for cron audit.
 */
export async function convergeAll(options: { sampleSize?: number } = {}): Promise<ConvergeAllResult> {
  const startedAt = Date.now();
  const sampleSize = Math.min(Math.max(options.sampleSize ?? 25, 0), 500);

  let staleLiquidationSweep: ConvergeAllResult["staleLiquidationSweep"];
  try {
    staleLiquidationSweep = await releaseStaleLiquidationLocks();
  } catch (err: any) {
    staleLiquidationSweep = { error: err?.message ?? String(err) };
    console.error("[convergeAll] stale liquidation sweep failed", err);
  }

  const liqRows = await prisma.$queryRaw<Array<{ gtin: string }>>`
    SELECT DISTINCT s."gtin"
    FROM "public"."ShopifyVariantLocationStock" s
    WHERE s."gtin" IS NOT NULL
      AND s."available" > 0
      AND s."sourceType" = 'physical'
      AND s."locationId" = ANY(${LIQUIDATION_LOCATION_IDS}::text[])
  `;
  const liqGtins = new Set(liqRows.map((r) => r.gtin));

  const dropRows = await prisma.$queryRaw<Array<{ gtin: string }>>`
    SELECT DISTINCT sv."gtin"
    FROM "public"."SupplierVariant" sv
    WHERE sv."supplierVariantId" LIKE 'stx\\_%' ESCAPE '\\'
      AND sv."gtin" IS NOT NULL
      AND (
        (
          sv."manualLock" = true
          AND (
            sv."manualNote" LIKE 'phase4:liquidation%'
            OR sv."manualNote" LIKE 'restock:liquidation%'
          )
        )
        OR (
          sv."manualLock" = false
          AND sv."manualNote" LIKE 'phase4:dropship%'
          AND sv."manualUpdatedAt" >= NOW() - INTERVAL '14 days'
          AND NOT EXISTS (
            SELECT 1
            FROM "public"."ShopifyVariantLocationStock" s
            WHERE s."sourceType" = 'physical'
              AND s."locationId" = ANY(${LIQUIDATION_LOCATION_IDS}::text[])
              AND s."available" > 0
              AND NULLIF(REGEXP_REPLACE(COALESCE(s."gtin", ''), '^0+', ''), '')
                = NULLIF(REGEXP_REPLACE(COALESCE(sv."gtin", ''), '^0+', ''), '')
          )
        )
      )
  `;
  const allGtins = new Set<string>([...liqGtins, ...dropRows.map((r) => r.gtin)]);

  const sample: ConvergeVariantResult[] = [];
  let changed = 0;
  let errors = 0;

  for (const gtin of allGtins) {
    try {
      const res = await convergeVariant(gtin);
      if (res.error) errors += 1;
      if (res.changed) {
        changed += 1;
        if (sample.length < sampleSize) sample.push(res);
      }
    } catch (err: any) {
      errors += 1;
      if (sample.length < sampleSize) {
        sample.push({
          gtin,
          physicalQty: 0,
          bussignyQty: 0,
          homeQty: 0,
          desired: "dropship",
          changed: false,
          changes: [],
          warnings: [],
          error: err?.message ?? "unknown",
        });
      }
    }
  }

  return {
    ok: true,
    scanned: allGtins.size,
    changed,
    errors,
    ms: Date.now() - startedAt,
    sample,
    staleLiquidationSweep,
  };
}
