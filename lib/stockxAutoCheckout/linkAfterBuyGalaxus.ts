import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  buildStockxOrderClaimIndex,
  findShopifyOrderMatchClaim,
  findStockxOrderClaim,
} from "@/app/lib/stockxCrossChannelClaims";
import { reconcileGalaxusOrderProcurement } from "@/galaxus/orders/galaxusProcurementReconcile";
import {
  linkOldestPendingStxUnit,
  reserveStxPurchaseUnitsForOrder,
  resolveSupplierVariantIdForGalaxusLine,
} from "@/galaxus/stx/purchaseUnits";
import type { StockxDesiredLane } from "@/lib/stockxAutoCheckout/types";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/terminalStatus";
import { closeStxUnitsQuiet } from "@/lib/stockxBuyer/terminalUnits";
import { liveStockxBuyOf, surplusRefusal } from "@/lib/stockxLifecycle/surplus";
import type { GalaxusAutoCheckoutResult } from "@/lib/stockxCheckout";
import { parseStockxEtaText } from "./etaText";

export type LinkGalaxusAfterBuyInput = {
  galaxusOrderDbId: string;
  galaxusOrderId: string;
  lineId: string;
  unitIndex?: number;
  productName: string;
  gtin?: string | null;
  sizeEU?: string | null;
  styleId?: string | null;
  sellChf: number;
  stockxOrderNumber: string;
  supplierCost: number;
  desiredLane: StockxDesiredLane;
  stockxCheckoutType?: string | null;
  estimatedDelivery?: string | Date | null;
};

/** Fields carried by the previous StockX buy that must not survive a re-buy on the same unit. */
export const NEW_PURCHASE_RESET = {
  stockxAwb: null,
  stockxTrackingUrl: null,
  stockxChainId: null,
  stockxStates: Prisma.DbNull,
} as const;

/**
 * Post-buy link for Galaxus (mirrors manual-entry durable path):
 * GalaxusStockxMatch upsert + StxPurchaseUnit reserve/link + procurement reconcile.
 */
export async function linkStockxBuyToGalaxus(input: LinkGalaxusAfterBuyInput): Promise<{
  ok: boolean;
  matchId: string | null;
  unitLinkStatus: string | null;
  error: string | null;
  /** True when the buy is an extra pair: the unit already has another live buy, nothing was written. */
  surplus?: boolean;
}> {
  const stockxOrderNumber = String(input.stockxOrderNumber || "").trim();
  const lineId = String(input.lineId || "").trim();
  if (!stockxOrderNumber || !lineId) {
    return { ok: false, matchId: null, unitLinkStatus: null, error: "Missing ids" };
  }

  const unitIndex = Math.max(0, Number(input.unitIndex ?? 0) || 0);
  const checkoutType =
    input.stockxCheckoutType ||
    (input.desiredLane === "EXPRESS" ? "EXPRESS" : "STANDARD");
  const cost = Number(input.supplierCost) || 0;
  const sell = Number(input.sellChf) || 0;

  const order = await prisma.galaxusOrder.findFirst({
    where: {
      OR: [{ id: input.galaxusOrderDbId }, { galaxusOrderId: input.galaxusOrderId }],
    },
    include: { lines: true },
  });
  if (!order) {
    return { ok: false, matchId: null, unitLinkStatus: null, error: "Order not found" };
  }
  const line = (order.lines || []).find((l) => l.id === lineId);
  if (!line) {
    return { ok: false, matchId: null, unitLinkStatus: null, error: "Line not found" };
  }

  const prismaAny = prisma as any;
  const existingOther = await prismaAny.galaxusStockxMatch.findFirst({
    where: {
      stockxOrderNumber,
      NOT: { galaxusOrderLineId: lineId },
    },
    select: { galaxusOrderId: true, galaxusOrderLineId: true },
  });
  if (existingOther) {
    return {
      ok: false,
      matchId: null,
      unitLinkStatus: null,
      error: `StockX ${stockxOrderNumber} already on another Galaxus line`,
    };
  }

  // One StockX order = one sale. A buy already linked to a Shopify line (auto-checkout or
  // sweep) must never also back a Galaxus line.
  const shopifyClaim = await findShopifyOrderMatchClaim({ stockxOrderNumber });
  if (shopifyClaim) {
    return {
      ok: false,
      matchId: null,
      unitLinkStatus: null,
      error: `StockX ${stockxOrderNumber} already linked to Shopify ${shopifyClaim.shopifyOrderName ?? shopifyClaim.shopifyLineItemId ?? shopifyClaim.id}`,
    };
  }

  // Decathlon, or a purchase unit of ANOTHER Galaxus order, already owns this buy: one buy, one sale.
  // (Before: the match was written first and the unit-link refusal was ignored.)
  const claim = findStockxOrderClaim(
    await buildStockxOrderClaimIndex({ stockxOrderNumbers: [stockxOrderNumber] }),
    null,
    stockxOrderNumber
  );
  if (claim && claim.channel === "decathlon") {
    return {
      ok: false,
      matchId: null,
      unitLinkStatus: null,
      error: `StockX ${stockxOrderNumber} already linked on decathlon`,
    };
  }
  const unitElsewhere = await prismaAny.stxPurchaseUnit.findFirst({
    where: {
      OR: [{ stockxOrderId: stockxOrderNumber }, { stockxOrderNumber }],
      NOT: { galaxusOrderId: order.galaxusOrderId },
    },
    select: { galaxusOrderId: true },
  });
  if (unitElsewhere) {
    return {
      ok: false,
      matchId: null,
      unitLinkStatus: null,
      error: `StockX ${stockxOrderNumber} already backs a unit of Galaxus order ${unitElsewhere.galaxusOrderId}`,
    };
  }

  // Checkout gives the promise as text ("by Dec 12", "Dec 12 – Dec 15"); `new Date(text)`
  // produced year-2001 garbage in StxPurchaseUnit. Parse it, or store nothing: the StockX
  // order API fills the exact window at the next AWB backfill.
  const etaWindow =
    input.estimatedDelivery instanceof Date
      ? Number.isNaN(input.estimatedDelivery.getTime())
        ? null
        : { min: input.estimatedDelivery, max: input.estimatedDelivery }
      : parseStockxEtaText(input.estimatedDelivery ?? null);
  const etaOk = etaWindow?.min ?? null;
  const etaMaxOk = etaWindow?.max ?? null;

  const payload = {
    galaxusOrderId: order.id,
    galaxusOrderRef: order.galaxusOrderId ?? null,
    galaxusOrderDate: order.orderDate ?? null,
    galaxusOrderLineId: line.id,
    unitIndex,
    galaxusLineNumber: line.lineNumber ?? null,
    galaxusProductName: input.productName || line.productName || "Item",
    galaxusDescription: line.description ?? null,
    galaxusSize: input.sizeEU ?? line.size ?? null,
    galaxusGtin: input.gtin ?? line.gtin ?? null,
    galaxusProviderKey: line.providerKey ?? null,
    galaxusSupplierSku: line.supplierSku ?? null,
    galaxusQuantity: Number(line.quantity ?? 0),
    galaxusUnitNetPrice: line.unitNetPrice,
    galaxusLineNetAmount: line.lineNetAmount,
    galaxusVatRate: line.vatRate,
    galaxusCurrencyCode: order.currencyCode ?? "CHF",
    stockxOrderNumber,
    stockxOrderId: stockxOrderNumber,
    stockxProductName: input.productName || line.productName || null,
    stockxSkuKey: input.styleId ?? line.supplierSku ?? null,
    stockxSizeEU: input.sizeEU ?? line.size ?? null,
    stockxPurchaseDate: new Date(),
    stockxAmount: cost,
    stockxCurrencyCode: String(order.currencyCode ?? "CHF"),
    stockxStatus: "ORDERED",
    stockxEstimatedDelivery: etaOk,
    stockxLatestEstimatedDelivery: etaMaxOk,
    stockxCheckoutType: checkoutType,
    matchConfidence: "auto_checkout",
    matchScore: 100,
    matchType: "STOCKX_AUTO_CHECKOUT",
    matchReasons: JSON.stringify([
      "stockx_auto_checkout_galaxus",
      `lane:${input.desiredLane}`,
      `sell:${sell}`,
    ]),
    updatedAt: new Date(),
  };

  // Re-buy on the same unit (new StockX order replaces the previous one): wipe the previous
  // buy's AWB / chain / tracking / states, same as the Shopify cancel-rebuy path, so the AWB
  // sync starts clean for the new order. Same order number = idempotent re-link, keep them.
  const prev = await prismaAny.galaxusStockxMatch.findUnique({
    where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: line.id, unitIndex } },
    select: { stockxOrderNumber: true, stockxStatus: true, stockxOrderId: true },
  });
  const prevNumber = String(prev?.stockxOrderNumber ?? "").trim();
  const sameBuy = Boolean(prev) && prevNumber === stockxOrderNumber;
  const isNewPurchaseLink = Boolean(prev) && !sameBuy;

  // The unit already holds a different LIVE buy: this one is a surplus pair, never a second link.
  const liveOther = sameBuy ? null : liveStockxBuyOf(prev);
  if (liveOther) {
    const refusal = surplusRefusal({
      channel: "galaxus",
      saleRef: `${order.galaxusOrderId}#${line.lineNumber ?? line.id}u${unitIndex}`,
      incoming: stockxOrderNumber,
      live: liveOther,
    });
    return { ok: false, matchId: null, unitLinkStatus: null, error: refusal.error, surplus: true };
  }

  let update: Record<string, unknown> = isNewPurchaseLink ? { ...payload, ...NEW_PURCHASE_RESET } : { ...payload };
  if (sameBuy) {
    // The same buy linked again (retry, duplicate job) must not regress what the lifecycle already wrote:
    // status (could be CANCELLED), purchase date, match type, and an ETA the StockX API already filled.
    for (const key of ["stockxStatus", "stockxPurchaseDate", "matchType", "matchReasons", "matchConfidence", "matchScore"]) {
      delete update[key];
    }
    if (!etaOk) delete update.stockxEstimatedDelivery;
    if (!etaMaxOk) delete update.stockxLatestEstimatedDelivery;
  }
  // A re-buy over a cancelled / refunded buy: its purchase unit must stop counting, even if the cancel never closed it.
  if (isNewPurchaseLink && isTerminalStockxBuyStatus(prev?.stockxStatus)) {
    await closeStxUnitsQuiet({
      status: prev?.stockxStatus,
      stockxOrderNumbers: [prevNumber],
      stockxOrderIds: [prev?.stockxOrderId],
    });
  }

  const match = await prismaAny.galaxusStockxMatch.upsert({
    where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: line.id, unitIndex } },
    update,
    create: payload,
    select: { id: true },
  });

  let unitLinkStatus: string | null = null;
  try {
    await reserveStxPurchaseUnitsForOrder(order.galaxusOrderId);
    const supplierVariantId = await resolveSupplierVariantIdForGalaxusLine(line);
    if (supplierVariantId) {
      const unitLink = await linkOldestPendingStxUnit({
        galaxusOrderId: order.galaxusOrderId,
        supplierVariantId,
        gtin: line.gtin,
        stockxOrderId: stockxOrderNumber,
        stockxOrderNumber,
        etaMin: etaOk,
        etaMax: etaMaxOk,
        checkoutType,
        stockxSettledAmount: cost,
        stockxSettledCurrency: payload.stockxCurrencyCode,
        allowMissingEta: true,
      });
      unitLinkStatus = String((unitLink as any)?.status ?? "unknown");
    } else {
      unitLinkStatus = "no_supplier_variant";
    }
  } catch (e: any) {
    unitLinkStatus = `unit_link_error:${e?.message || e}`;
  }

  await reconcileGalaxusOrderProcurement(order.galaxusOrderId, {
    skipAutoLink: true,
  }).catch((err) => {
    console.warn(
      "[GALAXUS][STX][AUTO] procurement reconcile skipped:",
      err?.message ?? err
    );
  });

  return { ok: true, matchId: match.id, unitLinkStatus, error: null };
}

/**
 * Checkout result for a paid buy whose link was refused (shared by the real checkout and its tests).
 * "surplus" (the unit already holds a LIVE other buy) is an extra pair, not a systemic failure: the night buyer
 * skips the line and keeps going. Any other refusal stays "link_fail" (halt).
 */
export function galaxusLinkFailResult(
  linked: { ok: boolean; surplus?: boolean; error?: string | null; matchId: string | null; unitLinkStatus: string | null },
  ctx: { stockxOrderNumber: string; totalChf: number | null; lane?: GalaxusAutoCheckoutResult["lane"]; pickReason?: string | null }
): GalaxusAutoCheckoutResult {
  return {
    kind: "needs_human",
    reason: linked.surplus ? "surplus" : "link_fail",
    detail: linked.error ?? `paid ${ctx.stockxOrderNumber} but link failed`,
    stockxOrderNumber: ctx.stockxOrderNumber,
    totalChf: ctx.totalChf,
    lane: ctx.lane,
    pickReason: ctx.pickReason ?? null,
    link: { matchId: linked.matchId, unitLinkStatus: linked.unitLinkStatus },
  };
}
