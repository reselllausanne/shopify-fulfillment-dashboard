import { prisma } from "@/app/lib/prisma";
import { isLocalOrManualStockxRef } from "@/galaxus/orders/localStockMatch";
import {
  latestStockxStep,
  type GalaxusDirectProcurementInfo,
} from "@/lib/galaxusDirectOpenUnits";

const text = (value: unknown): string | null => {
  const normalized = String(value ?? "").trim();
  return normalized || null;
};

type MatchRow = {
  shopifyLineItemId: string | null;
  stockxOrderNumber: string | null;
  stockxStatus: string | null;
  stockxStates: unknown;
  stockxAwb: string | null;
  stockxTrackingUrl: string | null;
  stockxEstimatedDelivery: Date | null;
  stockxLatestEstimatedDelivery: Date | null;
  matchType: string | null;
  localStockLotId: string | null;
};

const LOCAL_STATUSES = new Set(["PHYSICAL_STOCK", "LOCAL_STOCK", "ESSENTIAL_STOCK"]);

/** Pure: one OrderMatch row → procurement card (StockX in transit / local stock). */
export function procurementFromOrderMatch(
  row: MatchRow,
  unitIndex: number
): GalaxusDirectProcurementInfo {
  const reference = text(row.stockxOrderNumber);
  const status = String(row.stockxStatus ?? "").toUpperCase();
  const local =
    Boolean(row.localStockLotId) ||
    LOCAL_STATUSES.has(status) ||
    String(row.matchType ?? "") === "physical_fulfillment" ||
    String(row.matchType ?? "").toUpperCase() === "LOCAL_STOCK" ||
    isLocalOrManualStockxRef(reference);
  return {
    source: local ? "local" : "stockx",
    supplier: local ? "Stock local / manuel" : "StockX",
    unitIndex,
    reference,
    status: local
      ? text(row.stockxStatus) ?? "Réservée localement"
      : latestStockxStep(row.stockxStates, row.stockxStatus) ??
        (row.stockxAwb || row.stockxTrackingUrl ? "Expédiée — tracking disponible" : null),
    trackingNumber: text(row.stockxAwb),
    trackingUrl: text(row.stockxTrackingUrl),
    etaMin: row.stockxEstimatedDelivery?.toISOString() ?? null,
    etaMax: row.stockxLatestEstimatedDelivery?.toISOString() ?? null,
  };
}

/**
 * Where is each other pair of a Shopify order? Keyed by Shopify line item id.
 * Empty array = no supplier / stock linked yet (not bought).
 */
export async function loadShopifyOpenUnitProcurement(
  shopifyOrderId: string,
  lineItemIds: string[]
): Promise<Map<string, GalaxusDirectProcurementInfo[]>> {
  const out = new Map<string, GalaxusDirectProcurementInfo[]>();
  const orderId = text(shopifyOrderId);
  if (!orderId || lineItemIds.length === 0) return out;
  const rows = (await prisma.orderMatch.findMany({
    where: { shopifyOrderId: orderId, shopifyLineItemId: { in: lineItemIds } },
    orderBy: { createdAt: "asc" },
    select: {
      shopifyLineItemId: true,
      stockxOrderNumber: true,
      stockxStatus: true,
      stockxStates: true,
      stockxAwb: true,
      stockxTrackingUrl: true,
      stockxEstimatedDelivery: true,
      stockxLatestEstimatedDelivery: true,
      matchType: true,
      localStockLotId: true,
    },
  })) as MatchRow[];
  for (const row of rows) {
    const key = text(row.shopifyLineItemId);
    if (!key) continue;
    const list = out.get(key) ?? [];
    list.push(procurementFromOrderMatch(row, list.length));
    out.set(key, list);
  }
  return out;
}
