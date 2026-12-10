/**
 * Verified Shopify open-line loader for the AWB fallback path.
 *
 * The old fallback trusted an OrderMatch row's freshness and hardcoded
 * `remainingQuantity: 1` — which meant a cancelled order, a fully fulfilled
 * order, or a line already picked by a sibling scan could still be selected
 * as an "open" candidate and printed a wrong label.
 *
 * This loader turns OrderMatch rows into discovery *hints only* and then
 * re-queries live Shopify state (fulfillment orders + order shipping info)
 * to filter to lines that are actually open with real remaining quantity.
 */

import { prisma } from "@/app/lib/prisma";
import {
  fetchOrderFulfillmentMap,
  fetchOrderShippingInfo,
} from "@/lib/shopifyFulfillment";
import { listAllOpenUnits } from "@/lib/shopifyOrderOpenSiblings";
import { isValidStockxBuyAfterCustomerOrder } from "@/app/lib/stockxCausal";
import {
  resolveShopifyAwbFallbackMatch,
  type InboundPackageLike,
  type OpenShopifyLineCandidate,
  type ShopifyAwbFallbackMatch,
  type StockxOrderNumberOwnership,
  skuEquals,
} from "@/app/lib/shopifyAwbFallback";
import { shopifyMatchMinCreatedAt } from "@/app/lib/shopifyMatchEligibility";
import { searchLiveOpenShopifyLinesBySkus } from "@/lib/shopifyOpenOrdersBySku";

export type ShopifyOrderHint = {
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  shopifyLineItemId: string | null;
  shopifySku: string | null;
  shopifySizeEU: string | null;
  shopifyProductTitle: string | null;
  shopifyCreatedAt: string | Date | null;
};

/**
 * Load discovery *hints* for which Shopify orders to inspect for an inbound
 * package SKU. Combines OrderMatch (linked) + live Admin open lines (unlinked
 * Website-stock). Hints are NOT authoritative — caller verifies against live
 * fulfillment state.
 */
export async function loadShopifyOrderHintsForSku(params: {
  sku: string;
  sizeEU?: string | null;
  minCreatedAt?: Date;
}): Promise<ShopifyOrderHint[]> {
  const sku = String(params.sku ?? "").trim();
  if (!sku) return [];
  const minCreatedAt = params.minCreatedAt ?? shopifyMatchMinCreatedAt();
  // Discovery only — size filtered later (StockX US vs Shopify EU / SKU suffix).
  void params.sizeEU;

  const [rows, liveLines] = await Promise.all([
    prisma.orderMatch.findMany({
      where: {
        shopifyCreatedAt: { gte: minCreatedAt },
        AND: [
          {
            OR: [{ stockxAwb: null }, { stockxAwb: "" }],
          },
          {
            // Shopify SKUs often embed size: BASE-42 / BASE-XL
            OR: [
              { shopifySku: { equals: sku, mode: "insensitive" } },
              { shopifySku: { startsWith: `${sku}-`, mode: "insensitive" } },
            ],
          },
        ],
      },
      orderBy: { shopifyCreatedAt: "asc" },
      take: 60,
      select: {
        shopifyOrderId: true,
        shopifyOrderName: true,
        shopifyLineItemId: true,
        shopifySku: true,
        shopifySizeEU: true,
        shopifyProductTitle: true,
        shopifyCreatedAt: true,
      },
    }),
    searchLiveOpenShopifyLinesBySkus({
      skus: [sku],
      minCreatedAt,
      take: 40,
    }).catch((err) => {
      console.warn(
        "[shopifyOpenLineCandidates] live SKU hint search failed:",
        err instanceof Error ? err.message : err
      );
      return [] as Awaited<ReturnType<typeof searchLiveOpenShopifyLinesBySkus>>;
    }),
  ]);

  const byLineId = new Map<string, ShopifyOrderHint>();
  for (const live of liveLines) {
    const lineId = live.shopifyLineItemId;
    if (!lineId || byLineId.has(lineId)) continue;
    byLineId.set(lineId, {
      shopifyOrderId: live.shopifyOrderId,
      shopifyOrderName: live.shopifyOrderName,
      shopifyLineItemId: lineId,
      shopifySku: live.shopifySku,
      shopifySizeEU: live.sizeTitle,
      shopifyProductTitle: live.productTitle,
      shopifyCreatedAt: live.createdAt,
    });
  }
  for (const row of rows) {
    const lineId = String(row.shopifyLineItemId ?? "").trim();
    if (!lineId || byLineId.has(lineId)) continue;
    byLineId.set(lineId, row as ShopifyOrderHint);
  }
  return Array.from(byLineId.values());
}

/**
 * Pure filter — returns hints whose SKU matches the package and whose
 * causality holds (customer order created on or before StockX buy).
 * Exposed for tests so the discovery vs. verification split stays honest.
 */
export function filterVerifiedOpenCandidates(
  pkg: Pick<InboundPackageLike, "sku" | "purchaseDate">,
  candidates: OpenShopifyLineCandidate[]
): OpenShopifyLineCandidate[] {
  if (!pkg?.sku) return [];
  return (candidates ?? []).filter((c) => {
    if (!c.shopifyLineItemId) return false;
    if (!(Number(c.remainingQuantity) > 0)) return false;
    if (!skuEquals(pkg.sku, c.shopifySku)) return false;
    if (!isValidStockxBuyAfterCustomerOrder(c.shopifyCreatedAt, pkg.purchaseDate)) {
      return false;
    }
    return true;
  });
}

/**
 * For each unique Shopify order in the hints, load live fulfillment state and
 * emit one verified `OpenShopifyLineCandidate` per line that:
 *   - has real `remainingQuantity > 0` from `listAllOpenUnits`
 *   - has an SKU matching the inbound package's SKU
 *   - belongs to an order that is not cancelled and not fully fulfilled
 *   - passes strict causality (order created on or before StockX purchase)
 */
export async function loadVerifiedOpenShopifyLinesForPackage(params: {
  pkg: Pick<
    InboundPackageLike,
    "sku" | "sizeEU" | "purchaseDate" | "awb" | "stockxAccountKey"
  >;
  hints: ShopifyOrderHint[];
}): Promise<OpenShopifyLineCandidate[]> {
  const { pkg, hints } = params;
  if (!pkg?.sku) return [];

  const orderIds = Array.from(
    new Set(
      hints
        .map((h) => String(h.shopifyOrderId ?? "").trim())
        .filter((id) => id.length > 0)
    )
  );
  if (orderIds.length === 0) return [];

  // Bulk-load cancelled markers so we can skip whole orders cheaply.
  const cancelled = await prisma.shopifyOrder.findMany({
    where: { shopifyOrderId: { in: orderIds }, OR: [{ cancelledAt: { not: null } }, { financialStatus: { in: ["REFUNDED", "VOIDED"] } }] },
    select: { shopifyOrderId: true },
  });
  const cancelledSet = new Set(cancelled.map((r) => r.shopifyOrderId));

  const verified: OpenShopifyLineCandidate[] = [];

  for (const shopifyOrderId of orderIds) {
    if (cancelledSet.has(shopifyOrderId)) continue;

    let map: Awaited<ReturnType<typeof fetchOrderFulfillmentMap>>;
    let info: Awaited<ReturnType<typeof fetchOrderShippingInfo>>;
    try {
      [map, info] = await Promise.all([
        fetchOrderFulfillmentMap(shopifyOrderId),
        fetchOrderShippingInfo(shopifyOrderId),
      ]);
    } catch (err: any) {
      console.warn("[SHOPIFY-OPEN-VERIFY] load failed", {
        shopifyOrderId,
        error: err?.message || String(err),
      });
      continue;
    }
    if (!map?.order || !info?.lineItems?.nodes) continue;
    if (info.cancelledAt) continue;

    const openUnits = listAllOpenUnits({
      orderLineItems: info.lineItems.nodes,
      fulfillmentOrders: map.order.fulfillmentOrders.nodes,
    });
    if (openUnits.length === 0) continue; // fully fulfilled

    // Hint row(s) for this order — used to attach display metadata & created date.
    const hintsForOrder = hints.filter((h) => h.shopifyOrderId === shopifyOrderId);
    const orderName =
      hintsForOrder[0]?.shopifyOrderName ??
      (info as any).name ??
      null;
    const orderCreatedAt =
      hintsForOrder[0]?.shopifyCreatedAt ??
      (info as any).createdAt ??
      null;
    if (!orderCreatedAt) continue;

    for (const unit of openUnits) {
      if (!skuEquals(pkg.sku, unit.sku)) continue;
      if (!(Number(unit.remainingQuantity) > 0)) continue;
      verified.push({
        shopifyOrderId,
        shopifyOrderName: orderName,
        shopifyLineItemId: unit.lineItemId,
        shopifySku: unit.sku,
        shopifySizeEU: unit.variantTitle,
        shopifyProductTitle: unit.title,
        shopifyCreatedAt: orderCreatedAt,
        remainingQuantity: Number(unit.remainingQuantity),
      });
    }
  }

  // Final causal filter is done inside the resolver, but pre-filter here too
  // so callers can inspect the verified pool directly.
  return filterVerifiedOpenCandidates(pkg, verified);
}

/**
 * Who already owns this StockX order number? Looks in the three link tables
 * (Shopify OrderMatch, GalaxusStockxMatch + live StxPurchaseUnit, DecathlonStockxMatch).
 * Synthetic OrderMatch refs (ESS-, LOCAL-, ...) are not StockX orders and never count.
 */
export async function loadStockxOrderNumberOwnership(
  stockxOrderNumber: string
): Promise<StockxOrderNumberOwnership> {
  const num = String(stockxOrderNumber ?? "").trim();
  const empty: StockxOrderNumberOwnership = { shopifyLineItemIds: [], galaxus: false, decathlon: false };
  if (!num) return empty;
  const prismaAny = prisma as any;
  const where = { stockxOrderNumber: num };
  const [orderMatches, galaxusMatch, stxUnit, decathlonMatch] = await Promise.all([
    prismaAny.orderMatch.findMany({ where, select: { shopifyLineItemId: true } }),
    prismaAny.galaxusStockxMatch.findFirst({ where, select: { id: true } }),
    prismaAny.stxPurchaseUnit
      .findFirst({ where: { ...where, cancelledAt: null }, select: { id: true } })
      // Older DBs without cancelledAt: unfiltered claim.
      .catch(() => prismaAny.stxPurchaseUnit.findFirst({ where, select: { id: true } })),
    prismaAny.decathlonStockxMatch.findFirst({ where, select: { id: true } }),
  ]);
  return {
    shopifyLineItemIds: (orderMatches ?? [])
      .map((r: { shopifyLineItemId: string | null }) => String(r.shopifyLineItemId ?? "").trim())
      .filter(Boolean),
    galaxus: Boolean(galaxusMatch || stxUnit),
    decathlon: Boolean(decathlonMatch),
  };
}

/** Attach the StockX order number already stored on each line's OrderMatch (if any). */
async function attachLinkedStockxOrderNumbers(
  lines: OpenShopifyLineCandidate[]
): Promise<OpenShopifyLineCandidate[]> {
  const ids = Array.from(new Set(lines.map((l) => l.shopifyLineItemId).filter(Boolean)));
  if (ids.length === 0) return lines;
  const rows = await prisma.orderMatch.findMany({
    where: { shopifyLineItemId: { in: ids } },
    select: { shopifyLineItemId: true, stockxOrderNumber: true },
  });
  const byLine = new Map(rows.map((r) => [String(r.shopifyLineItemId), r.stockxOrderNumber]));
  return lines.map((l) => ({
    ...l,
    linkedStockxOrderNumber: byLine.has(l.shopifyLineItemId) ? byLine.get(l.shopifyLineItemId) ?? null : null,
  }));
}

/**
 * End-to-end: hints → verified open lines → exact / ambiguous / none.
 * This is the function scan-awb should call for the fallback path.
 *
 * Order of authority: the package's StockX order number (OrderMatch / Galaxus / Decathlon),
 * then SKU+size only when that number is unknown to all three. A line already linked to a
 * different StockX order is never a candidate.
 */
export async function resolveVerifiedShopifyAwbFallback(
  pkg: InboundPackageLike
): Promise<ShopifyAwbFallbackMatch> {
  if (!pkg?.sku) return { status: "none" };
  const pkgNumber = String(pkg.stockxOrderNumber ?? "").trim();
  const ownership = pkgNumber ? await loadStockxOrderNumberOwnership(pkgNumber) : null;
  if (ownership && ownership.shopifyLineItemIds.length === 0 && (ownership.galaxus || ownership.decathlon)) {
    // Owned by another channel: no need to hit Shopify, never fall back to SKU+size.
    return resolveShopifyAwbFallbackMatch(pkg, [], ownership);
  }
  const hints = await loadShopifyOrderHintsForSku({
    sku: String(pkg.sku),
    sizeEU: pkg.sizeEU ?? null,
  });
  if (hints.length === 0) return { status: "none" };

  const verified = await loadVerifiedOpenShopifyLinesForPackage({ pkg, hints });
  if (verified.length === 0) return { status: "none" };
  return resolveShopifyAwbFallbackMatch(
    pkg,
    await attachLinkedStockxOrderNumbers(verified),
    ownership
  );
}
