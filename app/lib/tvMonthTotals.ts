import { prisma } from "@/app/lib/prisma";
import { toNumberSafe } from "@/app/utils/numbers";
import { resolveOrderMatchCost } from "@/app/utils/matching";
import { galaxusLineNetRevenueChf } from "@/galaxus/orders/margin";
import { isNerGalaxusMarketplaceLine, nerMarginFromCaChf } from "@/galaxus/orders/nerMarketplaceMargin";
import { galaxusLineStockxCostChfByLineId } from "@/galaxus/orders/galaxusLineStockxCostMetrics";
import { resolveGalaxusLocalStockCostChf } from "@/galaxus/orders/localStockMatch";
import { isCrocsLightningMcQueenLine } from "@/galaxus/warehouse/lineInventorySource";
import { isTheWarehouseGalaxusLine } from "@/galaxus/warehouse/theCatalogStock";
import { aaaWarehouseMarginChf } from "@/app/lib/tvShopifySale";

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

/**
 * Month-to-date CA + margin for the TV strip (Europe/Zurich calendar month).
 * Margin = confirmed only (OrderMatch COGS, Galaxus linked buy / NER / warehouse).
 * No KickDB estimates — those inflated the strip (~10k brut) vs metrics (~5k).
 */
export async function buildTvMonthTotals(input: {
  monthStart: Date;
  monthEnd: Date;
  /** Live Shopify CA for today — used when ShopifyOrder sync lags. */
  liveShopifySalesToday: number;
}): Promise<TvMonthTotals> {
  const { monthStart, monthEnd, liveShopifySalesToday } = input;

  const [ads, shopifyOrders, matches, galaxusLines] = await Promise.all([
    prisma.dailyAdSpend.findMany({
      where: { date: { gte: monthStart, lte: monthEnd } },
      select: { amountChf: true },
    }),
    prisma.shopifyOrder.findMany({
      where: { createdAt: { gte: monthStart, lte: monthEnd }, cancelledAt: null },
      select: { totalSalesChf: true, netSalesChf: true, refundedAmountChf: true },
    }),
    prisma.orderMatch.findMany({
      where: { shopifyCreatedAt: { gte: monthStart, lte: monthEnd } },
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
        order: { orderDate: { gte: monthStart, lte: monthEnd }, cancelledAt: null },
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
        stockxMatches: {
          select: {
            stockxAmount: true,
            stockxOrderNumber: true,
            stockxOrderId: true,
            stockxChainId: true,
          },
        },
      },
    }),
  ]);

  let shopifySales = 0;
  for (const o of shopifyOrders) {
    const net = toNumberSafe(o.netSalesChf, NaN);
    shopifySales += Number.isFinite(net)
      ? net
      : toNumberSafe(o.totalSalesChf, 0) - toNumberSafe(o.refundedAmountChf, 0);
  }
  if (liveShopifySalesToday > shopifySales) shopifySales = liveShopifySalesToday;

  let shopifyMargin = 0;
  for (const m of matches) {
    const { cost, fullMargin } = resolveOrderMatchCost(m);
    const base = toNumberSafe(m.shopifyTotalPrice, 0) + toNumberSafe(m.manualRevenueAdjustment, 0);
    const pct = toNumberSafe(m.returnFeePercent, 0);
    const fee = m.returnReason
      ? toNumberSafe(m.returnFeeAmountChf, pct > 0 ? (toNumberSafe(m.shopifyTotalPrice, 0) * pct) / 100 : 0)
      : 0;
    const revenue = m.returnReason ? fee : base;
    if (!fullMargin && !m.returnReason && (cost <= 0 || revenue <= 0)) continue;
    shopifyMargin += revenue - cost;
  }

  const costById = await galaxusLineStockxCostChfByLineId(galaxusLines);
  let galaxusSales = 0;
  let galaxusMargin = 0;
  for (const line of galaxusLines) {
    const revenue = galaxusLineNetRevenueChf({
      lineNetAmount: line.lineNetAmount,
      priceLineAmount: line.priceLineAmount,
    });
    if (revenue == null) continue;
    galaxusSales += revenue;
    if (isNerGalaxusMarketplaceLine(line)) {
      galaxusMargin += nerMarginFromCaChf(revenue);
      continue;
    }
    const qty = Math.max(1, line.quantity ?? 1);
    const fixed = resolveGalaxusLocalStockCostChf({
      productName: line.productName,
      description: line.description,
      supplierSku: line.supplierSku,
    });
    const warehouse =
      fixed != null ||
      line.stockxMatches.some(isLocal) ||
      isCrocsLightningMcQueenLine(line) ||
      isTheWarehouseGalaxusLine(line);
    const warehouseMargin = aaaWarehouseMarginChf({
      revenue,
      qty,
      warehouse,
      fixedUnitCostChf: fixed?.costChf ?? null,
    });
    if (warehouseMargin != null) {
      galaxusMargin += warehouseMargin;
      continue;
    }
    const realCost = costById.get(line.id) ?? 0;
    if (realCost > 0) galaxusMargin += revenue - realCost;
    // Unbought STX: no estimate on the month strip (day feed still estimates).
  }

  const adsSpendChf = ads.reduce((a, r) => a + toNumberSafe(r.amountChf, 0), 0);
  const salesChf = shopifySales + galaxusSales;
  const marginChf = shopifyMargin + galaxusMargin;
  return {
    salesChf: Math.round(salesChf * 100) / 100,
    marginChf: Math.round(marginChf * 100) / 100,
    adsSpendChf: Math.round(adsSpendChf * 100) / 100,
    netMarginChf: Math.round((marginChf - adsSpendChf) * 100) / 100,
  };
}
