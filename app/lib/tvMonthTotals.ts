import { galaxusLineBulkUnitCostChf } from "@/inventory/bulkUnitCost";
import { prisma } from "@/app/lib/prisma";
import { toNumberSafe } from "@/app/utils/numbers";
import { shopifySellDateUtcWindow } from "@/app/utils/shopifySellDate";
import { resolveOrderMatchCost } from "@/app/utils/matching";
import { galaxusLineNetRevenueChf } from "@/galaxus/orders/margin";
import { isNerGalaxusMarketplaceLine, nerMarginFromCaChf } from "@/galaxus/orders/nerMarketplaceMargin";
import { galaxusLineStockxCostChfByLineId } from "@/galaxus/orders/galaxusLineStockxCostMetrics";
import { resolveGalaxusLocalStockCostChf } from "@/galaxus/orders/localStockMatch";
import { isCrocsLightningMcQueenLine } from "@/galaxus/warehouse/lineInventorySource";
import {
  aaaWarehouseMarginChf,
  estimateUnboughtMarginChf,
} from "@/app/lib/tvShopifySale";
import { loadStxQuotes, pickBuyChf } from "@/app/lib/tvLiveBuy";
import { restateStoredBuyChf } from "@/app/lib/stockxAllIn";

export type TvMonthTotals = {
  salesChf: number;
  marginChf: number;
  adsSpendChf: number;
  netMarginChf: number;
};

function isLocal(m: { stockxOrderNumber?: string | null }) {
  return String(m.stockxOrderNumber ?? "")
    .toUpperCase()
    .startsWith("LOCAL-STOCK");
}

function prevDayKey(todayKey: string): string | null {
  const [y, m, d] = todayKey.split("-").map(Number);
  if (!y || !m || !d) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * Month strip = ALL sales (same idea as the day TV), not metrics-matched-only.
 * Today comes from the live TV totals (so month CA >= today's CA).
 * Days before today: ShopifyOrder + Galaxus lines + same margin rules as the day feed.
 * Ads subtracted once at the end.
 */
export async function buildTvMonthTotals(input: {
  todayKey: string;
  todaySalesChf: number;
  todayMarginChf: number;
}): Promise<TvMonthTotals> {
  const { todayKey, todaySalesChf, todayMarginChf } = input;
  const monthStartKey = `${todayKey.slice(0, 8)}01`;
  const monthStart = shopifySellDateUtcWindow(monthStartKey);
  if (!monthStart) {
    return { salesChf: 0, marginChf: 0, adsSpendChf: 0, netMarginChf: 0 };
  }

  const yesterdayKey = prevDayKey(todayKey);
  const todayWindow = shopifySellDateUtcWindow(todayKey)!;
  const pastEnd = yesterdayKey ? shopifySellDateUtcWindow(yesterdayKey)!.end : null;
  const hasPast = Boolean(pastEnd && pastEnd >= monthStart.start);

  const adsPromise = prisma.dailyAdSpend.findMany({
    where: { date: { gte: monthStart.start, lte: todayWindow.end } },
    select: { amountChf: true },
  });

  if (!hasPast || !pastEnd) {
    const ads = await adsPromise;
    const adsSpendChf = ads.reduce((a, r) => a + toNumberSafe(r.amountChf, 0), 0);
    const salesChf = todaySalesChf;
    const marginChf = todayMarginChf;
    return {
      salesChf: Math.round(salesChf * 100) / 100,
      marginChf: Math.round(marginChf * 100) / 100,
      adsSpendChf: Math.round(adsSpendChf * 100) / 100,
      netMarginChf: Math.round((marginChf - adsSpendChf) * 100) / 100,
    };
  }

  const [ads, shopifyOrders, matches, galaxusLines] = await Promise.all([
    adsPromise,
    prisma.shopifyOrder.findMany({
      where: {
        createdAt: { gte: monthStart.start, lte: pastEnd },
        cancelledAt: null,
      },
      select: { totalSalesChf: true, netSalesChf: true, refundedAmountChf: true },
    }),
    prisma.orderMatch.findMany({
      where: { shopifyCreatedAt: { gte: monthStart.start, lte: pastEnd } },
      select: {
        shopifyProductTitle: true,
        shopifySku: true,
        shopifyTotalPrice: true,
        manualRevenueAdjustment: true,
        supplierCost: true,
        manualCostOverride: true,
        supplierSource: true,
        stockxStatus: true,
        stockxOrderNumber: true,
        returnReason: true,
        returnFeePercent: true,
        returnFeeAmountChf: true,
      },
    }),
    prisma.galaxusOrderLine.findMany({
      where: {
        order: { orderDate: { gte: monthStart.start, lte: pastEnd }, cancelledAt: null },
      },
      select: {
        id: true,
        orderId: true,
        quantity: true,
        productName: true,
        description: true,
        lineNetAmount: true,
        priceLineAmount: true,
        gtin: true,
        supplierSku: true,
        providerKey: true,
        supplierPid: true,
        supplierVariantId: true,
        order: { select: { orderDate: true, deliveryType: true } },
        stockxMatches: {
          select: {
            unitIndex: true,
            stockxAmount: true,
            stockxOrderNumber: true,
            stockxOrderId: true,
            stockxChainId: true,
          },
        },
      },
    }),
  ]);

  let pastShopifySales = 0;
  for (const o of shopifyOrders) {
    const net = toNumberSafe(o.netSalesChf, NaN);
    pastShopifySales += Number.isFinite(net)
      ? net
      : toNumberSafe(o.totalSalesChf, 0) - toNumberSafe(o.refundedAmountChf, 0);
  }

  let pastShopifyMargin = 0;
  let matchedShopifySales = 0;
  for (const m of matches) {
    const { cost, fullMargin } = resolveOrderMatchCost(m);
    const base = toNumberSafe(m.shopifyTotalPrice, 0) + toNumberSafe(m.manualRevenueAdjustment, 0);
    const pct = toNumberSafe(m.returnFeePercent, 0);
    const fee = m.returnReason
      ? toNumberSafe(m.returnFeeAmountChf, pct > 0 ? (toNumberSafe(m.shopifyTotalPrice, 0) * pct) / 100 : 0)
      : 0;
    const revenue = m.returnReason ? fee : base;
    if (!fullMargin && !m.returnReason && (cost <= 0 || revenue <= 0)) continue;
    pastShopifyMargin += revenue - cost;
    matchedShopifySales += revenue;
  }
  // Unmatched past Shopify CA: apply the matched margin rate (better than counting 0).
  const unmatchedPast = Math.max(0, pastShopifySales - matchedShopifySales);
  if (unmatchedPast > 0 && matchedShopifySales > 0) {
    pastShopifyMargin += unmatchedPast * (pastShopifyMargin / matchedShopifySales);
  }

  const costById = await galaxusLineStockxCostChfByLineId(galaxusLines);
  const pendingGtins = galaxusLines
    .filter((l) => !isNerGalaxusMarketplaceLine(l) && (costById.get(l.id) ?? 0) <= 0)
    .map((l) => l.gtin);
  const variantIds = galaxusLines.map((l) => l.supplierVariantId).filter(Boolean) as string[];
  const gtins = galaxusLines.map((l) => l.gtin).filter(Boolean) as string[];
  const [quotes, storedRows] = await Promise.all([
    loadStxQuotes(pendingGtins),
    prisma.supplierVariant.findMany({
      where: {
        OR: [
          ...(variantIds.length ? [{ supplierVariantId: { in: variantIds } }] : []),
          ...(gtins.length ? [{ gtin: { in: gtins } }] : []),
        ],
      },
      select: { supplierVariantId: true, gtin: true, standardBuyPrice: true, expressBuyPrice: true },
    }),
  ]);
  const byVariant = new Map<string, number>();
  const byGtin = new Map<string, number>();
  for (const r of storedRows) {
    const buy = toNumberSafe(r.standardBuyPrice, 0) || toNumberSafe(r.expressBuyPrice, 0);
    if (buy <= 0) continue;
    const restated = restateStoredBuyChf(buy);
    byVariant.set(r.supplierVariantId, restated);
    if (r.gtin) byGtin.set(r.gtin, restated);
  }

  let pastGalaxusSales = 0;
  let pastGalaxusMargin = 0;
  for (const line of galaxusLines) {
    const revenue = galaxusLineNetRevenueChf({
      lineNetAmount: line.lineNetAmount,
      priceLineAmount: line.priceLineAmount,
    });
    if (revenue == null) continue;
    pastGalaxusSales += revenue;
    if (isNerGalaxusMarketplaceLine(line)) {
      pastGalaxusMargin += nerMarginFromCaChf(revenue);
      continue;
    }
    const qty = Math.max(1, line.quantity ?? 1);
    const fixed = resolveGalaxusLocalStockCostChf({
      productName: line.productName,
      description: line.description,
      supplierSku: line.supplierSku,
    });
    const bulkUnitCost = galaxusLineBulkUnitCostChf(line, line.order);
    const warehouse =
      fixed != null ||
      line.stockxMatches.some(isLocal) ||
      isCrocsLightningMcQueenLine(line);
    const warehouseMargin = aaaWarehouseMarginChf({
      revenue,
      qty,
      warehouse,
      fixedUnitCostChf: fixed?.costChf ?? bulkUnitCost,
    });
    if (warehouseMargin != null) {
      pastGalaxusMargin += warehouseMargin;
      continue;
    }
    const realCost = costById.get(line.id) ?? 0;
    if (realCost > 0) {
      pastGalaxusMargin += revenue - realCost;
      continue;
    }
    const unit =
      pickBuyChf(quotes.get(String(line.gtin ?? "").trim()), false) ??
      (line.supplierVariantId ? byVariant.get(line.supplierVariantId) : undefined) ??
      (line.gtin ? byGtin.get(line.gtin) : undefined);
    const est = estimateUnboughtMarginChf(revenue, qty, unit);
    if (est != null) pastGalaxusMargin += est;
  }

  const adsSpendChf = ads.reduce((a, r) => a + toNumberSafe(r.amountChf, 0), 0);
  const salesChf = pastShopifySales + pastGalaxusSales + todaySalesChf;
  const marginChf = pastShopifyMargin + pastGalaxusMargin + todayMarginChf;
  return {
    salesChf: Math.round(salesChf * 100) / 100,
    marginChf: Math.round(marginChf * 100) / 100,
    adsSpendChf: Math.round(adsSpendChf * 100) / 100,
    netMarginChf: Math.round((marginChf - adsSpendChf) * 100) / 100,
  };
}
