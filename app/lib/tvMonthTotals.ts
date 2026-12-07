import { prisma } from "@/app/lib/prisma";
import { toNumberSafe } from "@/app/utils/numbers";
import { resolveOrderMatchCost } from "@/app/utils/matching";
import { galaxusLineNetRevenueChf } from "@/galaxus/orders/margin";
import { isNerGalaxusMarketplaceLine, nerMarginFromCaChf } from "@/galaxus/orders/nerMarketplaceMargin";
import { galaxusLineStockxCostChfByLineId } from "@/galaxus/orders/galaxusLineStockxCostMetrics";
import { resolveGalaxusLocalStockCostChf } from "@/galaxus/orders/localStockMatch";
import { isCrocsLightningMcQueenLine } from "@/galaxus/warehouse/lineInventorySource";
import { isTheWarehouseGalaxusLine } from "@/galaxus/warehouse/theCatalogStock";
import { aaaWarehouseMarginChf, estimateUnboughtMarginChf } from "@/app/lib/tvShopifySale";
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

/**
 * Month-to-date CA + margin for the TV strip (Europe/Zurich calendar month).
 * Same margin rules as the day feed; estimated asks that lose >20% of CA are skipped.
 */
export async function buildTvMonthTotals(input: {
  monthStart: Date;
  monthEnd: Date;
  /** Live Shopify CA for today — used when ShopifyOrder sync lags. */
  liveShopifySalesToday: number;
}): Promise<TvMonthTotals> {
  const { monthStart, monthEnd, liveShopifySalesToday } = input;

  const [ads, shopifyOrders, matches, galaxusLines, buyRows] = await Promise.all([
    prisma.dailyAdSpend.findMany({
      where: { date: { gte: monthStart, lte: monthEnd } },
      select: { amountChf: true },
    }),
    prisma.shopifyOrder.findMany({
      where: { createdAt: { gte: monthStart, lte: monthEnd }, cancelledAt: null },
      select: { totalSalesChf: true, netSalesChf: true, refundedAmountChf: true, createdAt: true },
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
          select: { stockxAmount: true, stockxOrderNumber: true, stockxOrderId: true, stockxChainId: true },
        },
      },
    }),
    prisma.supplierVariant.findMany({
      where: {
        OR: [{ standardBuyPrice: { gt: 0 } }, { expressBuyPrice: { gt: 0 } }],
        providerKey: { startsWith: "STX" },
      },
      select: { supplierVariantId: true, gtin: true, standardBuyPrice: true, expressBuyPrice: true },
      take: 0,
    }),
  ]);
  void buyRows;

  let shopifySales = 0;
  for (const o of shopifyOrders) {
    const net = toNumberSafe(o.netSalesChf, NaN);
    shopifySales += Number.isFinite(net)
      ? net
      : toNumberSafe(o.totalSalesChf, 0) - toNumberSafe(o.refundedAmountChf, 0);
  }
  // Live Shopify today can beat ShopifyOrder sync — never show a month CA below live today alone.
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

  const storedByVariant = new Map<string, number>();
  const storedByGtin = new Map<string, number>();
  const pendingGtins = galaxusLines
    .filter((l) => !isNerGalaxusMarketplaceLine(l))
    .map((l) => l.gtin)
    .filter(Boolean) as string[];
  const variantIds = galaxusLines.map((l) => l.supplierVariantId).filter(Boolean) as string[];
  if (variantIds.length || pendingGtins.length) {
    const rows = await prisma.supplierVariant.findMany({
      where: {
        OR: [
          ...(variantIds.length ? [{ supplierVariantId: { in: variantIds } }] : []),
          ...(pendingGtins.length ? [{ gtin: { in: pendingGtins } }] : []),
        ],
      },
      select: { supplierVariantId: true, gtin: true, standardBuyPrice: true, expressBuyPrice: true },
    });
    for (const r of rows) {
      const buy = toNumberSafe(r.standardBuyPrice, 0) || toNumberSafe(r.expressBuyPrice, 0);
      if (buy <= 0) continue;
      storedByVariant.set(r.supplierVariantId, restateStoredBuyChf(buy));
      if (r.gtin) storedByGtin.set(r.gtin, restateStoredBuyChf(buy));
    }
  }
  const quotes = await loadStxQuotes(pendingGtins);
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
    if (realCost > 0) {
      galaxusMargin += revenue - realCost;
      continue;
    }
    const unit =
      pickBuyChf(quotes.get(String(line.gtin ?? "").trim()), false) ??
      (line.supplierVariantId ? storedByVariant.get(line.supplierVariantId) : undefined) ??
      (line.gtin ? storedByGtin.get(line.gtin) : undefined);
    const est = estimateUnboughtMarginChf(revenue, qty, unit);
    if (est != null) galaxusMargin += est;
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
