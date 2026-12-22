import { prisma } from "@/app/lib/prisma";
import {
  buildStockxOrderClaimIndex,
  findStockxOrderClaim,
  findShopifyOrderMatchClaim,
  registerStockxOrderClaim,
} from "@/app/lib/stockxCrossChannelClaims";
import { applyStockxDetailsToDecathlonMatchFields } from "@/decathlon/stx/manualStockxEnrich";
import {
  extractStockxVariantId,
  synthesizeBuyOrderDetailsFromListNode,
  type StockxBuyingNode,
} from "@/galaxus/stx/stockxClient";
import { paidAmountFromList } from "@/galaxus/stx/paidAmount";
import { getCachedStockxBuyingOrders } from "@/galaxus/stx/buyingOrdersCache";
import {
  computeCausalTimeDiffHours,
  isValidGalaxusStockxCausalBuy,
} from "@/app/lib/stockxCausal";
import {
  getStxLinkStatusForOrder,
  linkOldestPendingStxUnit,
  resolveGalaxusOrderByIdOrRef,
  resolveSupplierVariantIdForGalaxusLine,
  reserveStxPurchaseUnitsForOrder,
  shouldWriteGalaxusMatchForLinkResult,
} from "@/galaxus/stx/purchaseUnits";
import {
  galaxusLineWarehouseStockHint,
  isGalaxusStxSupplierLine,
} from "@/galaxus/warehouse/lineInventorySource";
import {
  listStockxAccountTokens,
  resolveStockxBearerToken,
} from "@/lib/stockxToken";
import { shouldSkipGalaxusOrderForMatching } from "@/galaxus/orders/openGalaxusOrderFilter";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";

const computeTimeDiffHours = computeCausalTimeDiffHours;

const AUTO_LINK_PENDING_PAGES = Math.max(
  1,
  Math.min(8, Number(process.env.STOCKX_AUTO_LINK_PENDING_PAGES ?? "4"))
);
/** Historical off by default — PENDING covers active buys; HISTORICAL was extra 429 fuel. */
const AUTO_LINK_HISTORICAL_PAGES = Math.max(
  0,
  Math.min(4, Number(process.env.STOCKX_AUTO_LINK_HISTORICAL_PAGES ?? "0"))
);

export type AutoLinkGalaxusStockxBuysOptions = {
  /** Caller already ran reserve (e.g. procurement reconcile). */
  skipReserve?: boolean;
  /**
   * Prefetched StockX buys (with the bearer that owns them).
   * Bulk runners fetch PENDING+HISTORICAL once and pass this to avoid
   * hammering StockX once per Galaxus order.
   */
  prefetchedBuys?: Array<{
    node: StockxBuyingNode;
    token: string;
  }>;
};

/**
 * Resolve the StockX variant ids (stx_ prefix stripped) for an order's STX lines.
 * Cheap pre-filter: lets a bulk sweep skip the heavy procurement reconcile for orders
 * whose lines cannot possibly match any prefetched buy.
 */
export async function resolveGalaxusOrderStxVariantIds(order: {
  lines?: any[] | null;
}): Promise<string[]> {
  const out: string[] = [];
  for (const line of order.lines ?? []) {
    if (!isGalaxusStxSupplierLine(line) || galaxusLineWarehouseStockHint(line)) continue;
    const svid = await resolveSupplierVariantIdForGalaxusLine(line).catch(() => null);
    if (svid) out.push(svid.replace(/^stx_/i, "").trim());
  }
  return out;
}

/**
 * A cancelled / refunded buy no longer occupies its unit: the line needs a link again and a fresh buy
 * (night buyer, manual, or this sweep) must be able to take the unit. Blank / unknown status = live.
 */
type SweepMatch = {
  galaxusOrderLineId?: unknown;
  unitIndex?: unknown;
  stockxOrderNumber?: string | null;
  stockxStatus?: string | null;
};

export function filterGalaxusLinesNeedingStockxAutoLink(lines: any[], matches: SweepMatch[]) {
  return (lines ?? []).filter((line) => {
    if (!isGalaxusStxSupplierLine(line) || galaxusLineWarehouseStockHint(line)) return false;
    const qty = Math.max(1, Math.round(Number(line.quantity ?? 1)));
    const linked = (matches ?? []).filter(
      (m) => String(m.galaxusOrderLineId ?? "") === String(line.id) && linkedBuyBlocksNewPurchase(m)
    ).length;
    return linked < qty;
  });
}

export function nextUnlinkedUnitIndex(
  lineId: string,
  qty: number,
  matches: SweepMatch[],
  startFrom = 0
): number | null {
  for (let unitIndex = startFrom; unitIndex < qty; unitIndex++) {
    const taken = (matches ?? []).some(
      (m) =>
        String(m.galaxusOrderLineId ?? "") === String(lineId) &&
        Number(m.unitIndex ?? 0) === unitIndex &&
        linkedBuyBlocksNewPurchase(m)
    );
    if (!taken) return unitIndex;
  }
  return null;
}

/** Assign unclaimed StockX buys to pending units on this Galaxus order (FIFO by purchase time vs order date). */
export async function autoLinkUnclaimedStockxBuysForGalaxusOrder(
  orderIdOrRef: string,
  options?: AutoLinkGalaxusStockxBuysOptions
) {
  const order = await resolveGalaxusOrderByIdOrRef(orderIdOrRef);
  if (!order) return { linked: 0, reason: "not_found" as const };

  if (
    shouldSkipGalaxusOrderForMatching({
      cancelledAt: (order as any).cancelledAt,
      archivedAt: (order as any).archivedAt,
      lines: order.lines ?? [],
    })
  ) {
    return { linked: 0, reason: "nothing_to_link" as const };
  }

  const prismaAny = prisma as any;
  const existingMatches = await prismaAny.galaxusStockxMatch.findMany({
    where: { galaxusOrderId: order.id },
  });

  const linesToLink = filterGalaxusLinesNeedingStockxAutoLink(order.lines ?? [], existingMatches);
  if (linesToLink.length === 0) {
    return { linked: 0, reason: "nothing_to_link" as const };
  }

  const auth = await resolveStockxBearerToken();
  const accountTokens = await listStockxAccountTokens();
  const tokens =
    accountTokens.length > 0
      ? accountTokens
      : auth
        ? [{ token: auth.token, source: auth.source, customerUuid: null }]
        : [];
  if (tokens.length === 0) return { linked: 0, reason: "no_token" as const };

  if (!options?.skipReserve) {
    await reserveStxPurchaseUnitsForOrder(order.galaxusOrderId);
  }
  const status = await getStxLinkStatusForOrder(order.galaxusOrderId);
  const needsLink = status.buckets.some((b) => b.linked < b.needed);
  if (!needsLink) {
    return { linked: 0, reason: "nothing_to_link" as const };
  }

  // StockX `state: null` returns 0 rows. Active buys live in PENDING.
  // Cached PENDING (+ short HISTORICAL) per account — no full history re-pagination.
  type BuyCandidate = {
    node: StockxBuyingNode;
    token: string;
  };
  const buyingOrders: BuyCandidate[] = [];
  const seenBuy = new Set<string>();
  const pushBuy = (node: BuyCandidate["node"], token: string) => {
    const key = `${String(node.orderId ?? "").trim()}::${String(node.orderNumber ?? "").trim()}`;
    if (key === "::" || seenBuy.has(key)) return;
    seenBuy.add(key);
    buyingOrders.push({ node, token });
  };

  if (options?.prefetchedBuys?.length) {
    for (const row of options.prefetchedBuys) pushBuy(row.node, row.token);
  } else {
    for (const account of tokens) {
      const pendingRes = await getCachedStockxBuyingOrders(account.token, {
        first: 100,
        maxPages: AUTO_LINK_PENDING_PAGES,
        state: "PENDING",
      }).catch((err: any) => {
        console.warn("[GALAXUS][STX][AUTO_LINK] PENDING list failed", {
          source: account.source,
          error: err?.message ?? err,
        });
        return { nodes: [] as StockxBuyingNode[], fromCache: false, durationMs: 0 };
      });
      const historicalRes =
        AUTO_LINK_HISTORICAL_PAGES > 0
          ? await getCachedStockxBuyingOrders(account.token, {
              first: 100,
              maxPages: AUTO_LINK_HISTORICAL_PAGES,
              state: "HISTORICAL",
            }).catch((err: any) => {
              console.warn("[GALAXUS][STX][AUTO_LINK] HISTORICAL list failed", {
                source: account.source,
                error: err?.message ?? err,
              });
              return { nodes: [] as StockxBuyingNode[], fromCache: false, durationMs: 0 };
            })
          : { nodes: [] as StockxBuyingNode[], fromCache: true, durationMs: 0 };
      console.log("[GALAXUS][STX][AUTO_LINK] buying lists", {
        source: account.source,
        pending: pendingRes.nodes.length,
        historical: historicalRes.nodes.length,
        pendingFromCache: pendingRes.fromCache,
        historicalFromCache: historicalRes.fromCache,
        pendingMs: pendingRes.durationMs,
        historicalMs: historicalRes.durationMs,
      });
      for (const node of [...pendingRes.nodes, ...historicalRes.nodes]) {
        pushBuy(node, account.token);
      }
    }
  }

  const claimIndex = await buildStockxOrderClaimIndex({
    stockxOrderIds: buyingOrders.map((o) => o.node.orderId),
    stockxOrderNumbers: buyingOrders.map((o) => o.node.orderNumber),
  });

  const orderDateIso = order.orderDate
    ? new Date(order.orderDate).toISOString()
    : new Date().toISOString();
  let linked = 0;

  for (const line of linesToLink) {
    const qty = Math.max(1, Math.round(Number(line.quantity ?? 1)));
    const supplierVariantId = await resolveSupplierVariantIdForGalaxusLine(line);
    if (!supplierVariantId) continue;

    const variantId = supplierVariantId.replace(/^stx_/i, "");
    const candidates = buyingOrders
      .filter(({ node }) => {
        const vid = extractStockxVariantId(node, null);
        if (!vid || vid !== variantId) return false;
        if (!isValidGalaxusStockxCausalBuy(orderDateIso, node.purchaseDate ?? node.creationDate ?? null)) {
          return false;
        }
        return !findStockxOrderClaim(claimIndex, node.orderId, node.orderNumber);
      })
      .map(({ node, token }) => ({
        node,
        token,
        timeDiff: computeTimeDiffHours(
          orderDateIso,
          node.purchaseDate ?? node.creationDate ?? null
        ),
      }))
      .filter((c) => c.timeDiff != null)
      .sort((a, b) => (a.timeDiff ?? 0) - (b.timeDiff ?? 0));

    let searchFrom = 0;
    for (const { node } of candidates) {
      const unitIndex = nextUnlinkedUnitIndex(String(line.id), qty, existingMatches, searchFrom);
      if (unitIndex == null) break;

      const chainId = String(node.chainId ?? "").trim();
      const buyOrderId = String(node.orderId ?? "").trim();
      if (!chainId || !buyOrderId) continue;

      // List-only link: buying feed already has variant/amount/ETA. Skip GET_BUY_ORDER
      // (that call is what 429'd the whole Bulk/Match path).
      const details = synthesizeBuyOrderDetailsFromListNode(node);

      const auto = applyStockxDetailsToDecathlonMatchFields(node, details, {
        matchReasons: ["AUTO_LINK_ON_FETCH"],
      });
      const stockxOrderNumber =
        String(auto.stockxOrderNumber ?? node.orderNumber ?? buyOrderId).trim() || buyOrderId;

      // Belt-and-suspenders vs the claim index: a StockX buy already linked to a Shopify
      // line (e.g. linked after the index was built) must never also back a Galaxus line.
      // Checked BEFORE linkOldestPendingStxUnit so a refusal leaves no unit link behind.
      const shopifyClaim = await findShopifyOrderMatchClaim({
        stockxOrderNumber,
        stockxOrderId: buyOrderId,
      });
      if (shopifyClaim) {
        console.warn("[GALAXUS][STX][AUTO_LINK] skipped buy already linked to Shopify", {
          stockxOrderId: buyOrderId,
          stockxOrderNumber,
          shopifyOrderName: shopifyClaim.shopifyOrderName,
        });
        continue;
      }

      // The list gives the bare ask for recent buys: the match gets the all-in estimate, and the unit keeps
      // no settled amount, so the linked-unit refresh reads the amount really paid (no extra call here).
      const paid = paidAmountFromList(node.amount, node.currencyCode);
      const stockxAmount = paid?.amount ?? null;

      const linkResult = await linkOldestPendingStxUnit({
        galaxusOrderId: order.galaxusOrderId,
        supplierVariantId,
        gtin: line.gtin,
        stockxOrderId: buyOrderId,
        stockxOrderNumber,
        awb: auto.stockxAwb,
        etaMin: auto.stockxEstimatedDelivery,
        etaMax: auto.stockxLatestEstimatedDelivery,
        stockxSettledAmount: paid?.source === "estimated" ? null : stockxAmount,
        stockxSettledCurrency: auto.stockxCurrencyCode,
        allowMissingEta: true,
      });

      if (!shouldWriteGalaxusMatchForLinkResult(linkResult)) {
        // Includes `already_linked_other_order` — the StockX buy backs a unit
        // on a different Galaxus order. Writing a match here creates a stale
        // duplicate that /scan later treats as an auto-print target.
        if (linkResult.status === "already_linked_other_order") {
          console.warn("[GALAXUS][STX][AUTO_LINK] skipped cross-order duplicate", {
            stockxOrderId: buyOrderId,
            currentGalaxusOrderId: order.galaxusOrderId,
            otherGalaxusOrderId: (linkResult as any).otherGalaxusOrderId,
          });
        }
        continue;
      }

      // Belt-and-suspenders: refuse to write when a live match already exists
      // for this StockX buy on any other line/unit (covers legacy rows where
      // no StxPurchaseUnit was created).
      const conflictingMatch = await prismaAny.galaxusStockxMatch.findFirst({
        where: {
          OR: [
            ...(buyOrderId ? [{ stockxOrderId: buyOrderId }] : []),
            ...(stockxOrderNumber ? [{ stockxOrderNumber }] : []),
          ],
          NOT: {
            galaxusOrderLineId: line.id,
            unitIndex,
          },
        },
        select: { id: true, galaxusOrderRef: true, galaxusOrderLineId: true },
      });
      if (conflictingMatch) {
        console.warn("[GALAXUS][STX][AUTO_LINK] skipped duplicate match row", {
          stockxOrderId: buyOrderId,
          stockxOrderNumber,
          existingMatchId: conflictingMatch.id,
          existingOrderRef: conflictingMatch.galaxusOrderRef,
        });
        continue;
      }

      registerStockxOrderClaim(claimIndex, {
        channel: "galaxus",
        matchId: `${line.id}:${unitIndex}`,
        stockxOrderId: buyOrderId,
        stockxOrderNumber,
      });

      const payload = {
        galaxusOrderId: order.id,
        galaxusOrderRef: order.galaxusOrderId ?? null,
        galaxusOrderDate: order.orderDate ?? null,
        galaxusOrderLineId: line.id,
        unitIndex,
        galaxusLineNumber: line.lineNumber ?? null,
        galaxusProductName: line.productName ?? "Item",
        galaxusDescription: line.description ?? null,
        galaxusSize: line.size ?? null,
        galaxusGtin: line.gtin ?? null,
        galaxusProviderKey: line.providerKey ?? null,
        galaxusSupplierSku: line.supplierSku ?? null,
        galaxusQuantity: qty,
        galaxusUnitNetPrice: line.unitNetPrice,
        galaxusLineNetAmount: line.lineNetAmount,
        galaxusVatRate: line.vatRate,
        galaxusCurrencyCode: order.currencyCode ?? "CHF",
        stockxChainId: auto.stockxChainId,
        stockxOrderId: buyOrderId,
        stockxOrderNumber,
        stockxVariantId: auto.stockxVariantId,
        stockxProductName: auto.stockxProductName,
        stockxSkuKey: auto.stockxSkuKey,
        stockxSizeEU: auto.stockxSizeEU,
        stockxPurchaseDate: auto.stockxPurchaseDate,
        stockxAmount,
        stockxCurrencyCode: auto.stockxCurrencyCode,
        stockxStatus: auto.stockxStatus,
        stockxEstimatedDelivery: auto.stockxEstimatedDelivery,
        stockxLatestEstimatedDelivery: auto.stockxLatestEstimatedDelivery,
        stockxAwb: auto.stockxAwb,
        stockxTrackingUrl: auto.stockxTrackingUrl,
        stockxCheckoutType: auto.stockxCheckoutType,
        stockxStates: auto.stockxStates,
        matchConfidence: "high",
        matchScore: 1,
        matchType: "AUTO_LINK",
        matchReasons: JSON.stringify(["AUTO_LINK_ON_FETCH", `COST_${(paid?.source ?? "unknown").toUpperCase()}`]),
        timeDiffHours: computeTimeDiffHours(orderDateIso, node.purchaseDate ?? node.creationDate),
        updatedAt: new Date(),
      };

      await prismaAny.galaxusStockxMatch.upsert({
        where: {
          galaxusOrderLineId_unitIndex: { galaxusOrderLineId: line.id, unitIndex },
        },
        update: payload,
        create: payload,
      });
      existingMatches.push(payload);

      linked += 1;
      searchFrom = unitIndex + 1;
    }
  }

  return { linked, reason: linked > 0 ? ("linked" as const) : ("no_candidates" as const) };
}
