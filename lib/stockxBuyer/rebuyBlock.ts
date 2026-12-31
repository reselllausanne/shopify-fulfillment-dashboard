import { prisma } from "@/app/lib/prisma";
import { galaxusUnitNetRevenueChf } from "@/galaxus/orders/margin";
import { isNeverBuyStockx } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import { isStockxAutoBuyExcluded } from "@/lib/stockxAutoCheckout/precheckAvailability";
import type { RefundLink } from "@/lib/stockxBuyer/refundMail";
import { loadOwnedStockIndex, normStockGtin, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";

function terminal(status: string | null | undefined): boolean {
  const s = String(status ?? "").toUpperCase();
  return s.includes("CANCEL") || s.includes("REFUND");
}

/** Why a just-cancelled linked buy must not be purchased again. Null = the queue may try. */
export async function rebuyBlockReason(link: RefundLink): Promise<string | null> {
  const owned = await loadOwnedStockIndex().catch(() => null);
  if (link.source === "galaxus") {
    const row = await prisma.galaxusStockxMatch.findFirst({
      where: { stockxOrderNumber: link.stockxOrderNumber },
      include: { order: true, orderLine: true },
    });
    if (!row) return "ligne_introuvable";
    const siblings = await prisma.galaxusStockxMatch.findMany({
      where: { galaxusOrderLineId: row.galaxusOrderLineId, NOT: { stockxOrderNumber: link.stockxOrderNumber } },
      select: { stockxOrderNumber: true, stockxStatus: true },
    });
    const live = siblings.find((s) => s.stockxOrderNumber && !terminal(s.stockxStatus));
    if (live) return `deja_rachete ${live.stockxOrderNumber}`;
    if (row.order.cancelledAt) return "commande_annulee";
    if (row.order.deliveryType !== "direct_delivery") return "entrepot";
    if (row.orderLine.warehouseMarkedShippedAt) return "deja_expedie";
    const title = row.orderLine.productName;
    if (isNeverBuyStockx({ title, gtin: row.orderLine.gtin, sku: row.orderLine.supplierSku }).blocked) return "exclu";
    if (isStockxAutoBuyExcluded({ title, sku: row.orderLine.supplierSku }).excluded) return "exclu";
    if (owned && ownedStockBlocks(owned, { gtin: row.galaxusGtin })) return "stock_local";
    const sale = galaxusUnitNetRevenueChf(row.orderLine) ?? 0;
    const gtin = normStockGtin(row.orderLine.gtin);
    if (gtin && sale > 0) {
      const variant = await prisma.supplierVariant.findFirst({
        // Our warehouse rows (whs:) have no buy price: they would hide the « too expensive » check.
        where: { gtin: { in: [gtin, gtin.padStart(13, "0"), gtin.padStart(14, "0")] }, NOT: { supplierVariantId: { startsWith: "whs:" } } },
        select: { standardBuyPrice: true, expressBuyPrice: true },
      });
      const prices = [variant?.standardBuyPrice, variant?.expressBuyPrice]
        .map((n) => Number(n))
        .filter((n) => n > 15);
      const cheapest = prices.length ? Math.min(...prices) : null;
      if (cheapest != null && cheapest > sale * 1.1 + 0.01) {
        return `trop_cher feed ${cheapest.toFixed(0)} vs vente ${sale.toFixed(0)}`;
      }
    }
    return null;
  }

  const row = await prisma.orderMatch.findFirst({
    where: { stockxOrderNumber: link.stockxOrderNumber },
    select: {
      shopifyOrderName: true,
      shopifyLineItemId: true,
      shopifyProductTitle: true,
      shopifySku: true,
      shopifyTotalPrice: true,
    },
  });
  if (!row) return "ligne_introuvable";
  const siblings = await prisma.orderMatch.findMany({
    where: { shopifyLineItemId: row.shopifyLineItemId, NOT: { stockxOrderNumber: link.stockxOrderNumber } },
    select: { stockxOrderNumber: true, stockxStatus: true },
  });
  const live = siblings.find((s) => s.stockxOrderNumber && !s.stockxOrderNumber.startsWith("pp:") && !terminal(s.stockxStatus));
  if (live) return `deja_rachete ${live.stockxOrderNumber}`;
  const order = await prisma.shopifyOrder.findFirst({
    where: { orderName: { in: [row.shopifyOrderName, row.shopifyOrderName.replace(/^#/, "")] } },
    select: { cancelledAt: true, financialStatus: true },
  });
  if (order?.cancelledAt || String(order?.financialStatus ?? "").toUpperCase().includes("REFUND")) return "commande_annulee";
  if (isNeverBuyStockx({ title: row.shopifyProductTitle, sku: row.shopifySku }).blocked) return "exclu";
  if (isStockxAutoBuyExcluded({ title: row.shopifyProductTitle, sku: row.shopifySku }).excluded) return "exclu";
    if (owned && ownedStockBlocks(owned, { sku: row.shopifySku })) return "stock_local";
    return null;
  }
