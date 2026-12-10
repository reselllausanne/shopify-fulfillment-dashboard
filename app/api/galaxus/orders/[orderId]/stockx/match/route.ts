import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import {
  matchShopifyToSupplier,
  type NormalizedSupplierOrder,
  type ShopifyLineItem,
} from "@/app/utils/matching";
import {
  fetchStockxBuyOrderDetailsFull,
} from "@/galaxus/stx/stockxClient";
import { getCachedStockxBuyingOrders } from "@/galaxus/stx/buyingOrdersCache";
import {
  computeCausalTimeDiffHours,
  isValidGalaxusStockxCausalBuy,
} from "@/app/lib/stockxCausal";
import { shouldSkipGalaxusOrderForMatching } from "@/galaxus/orders/openGalaxusOrderFilter";
import { resolveSupplierVariantIdForGalaxusLine } from "@/galaxus/stx/purchaseUnits";
import {
  galaxusLineWarehouseStockHint,
  isCrocsLightningMcQueenLine,
} from "@/galaxus/warehouse/lineInventorySource";
import {
  buildStockxOrderClaimIndex,
  registerStockxOrderClaim,
} from "@/app/lib/stockxCrossChannelClaims";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import { closeStxUnitsQuiet } from "@/lib/stockxBuyer/terminalUnits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normalizeStockxOrder(node: any): NormalizedSupplierOrder {
  const product = node?.productVariant?.product ?? {};
  const variant = node?.productVariant ?? {};
  const size =
    node?.localizedSizeTitle ??
    variant?.traits?.size ??
    variant?.sizeChart?.baseSize ??
    null;
  return {
    supplierOrderNumber: node?.orderNumber ?? "",
    chainId: node?.chainId ?? "",
    orderId: node?.orderId ?? "",
    purchaseDate: node?.purchaseDate ?? node?.creationDate ?? "",
    offerAmount: node?.amount ?? null,
    totalTTC: null,
    productTitle: product?.title ?? product?.name ?? "Item",
    productName: product?.name ?? product?.title ?? null,
    skuKey: product?.styleId ?? product?.model ?? "",
    sizeEU: size,
    statusKey: node?.state?.statusKey ?? null,
    statusTitle: node?.state?.statusTitle ?? null,
    currencyCode: node?.currencyCode ?? null,
    estimatedDeliveryDate: node?.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null,
    latestEstimatedDeliveryDate: node?.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? null,
    productVariantId: variant?.id ?? null,
  };
}

function buildLineItem(order: any, line: any): ShopifyLineItem {
  const orderDate =
    typeof order.orderDate === "string"
      ? order.orderDate
      : order.orderDate
      ? new Date(order.orderDate).toISOString()
      : new Date().toISOString();
  return {
    shopifyOrderId: order.id,
    orderName: order.orderNumber ?? order.galaxusOrderId,
    createdAt: orderDate,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: null,
    customerEmail: order.customerEmail ?? null,
    customerName: order.customerName ?? null,
    customerFirstName: null,
    customerLastName: null,
    shippingCountry: order.customerCountry ?? null,
    shippingCity: order.customerCity ?? null,
    lineItemId: line.id,
    title: line.productName ?? "Item",
    sku: line.supplierSku ?? line.supplierVariantId ?? line.providerKey ?? null,
    variantTitle: line.size ?? null,
    quantity: Number(line.quantity ?? 0),
    price: String(line.unitNetPrice ?? "0"),
    totalPrice: String(line.lineNetAmount ?? "0"),
    currencyCode: order.currencyCode ?? "CHF",
    sizeEU: line.size ?? null,
    lineItemImageUrl: null,
  };
}

const computeTimeDiffHours = computeCausalTimeDiffHours;

async function fetchTrackingDetails(token: string, chainId: string, orderId: string) {
  try {
    const details = await fetchStockxBuyOrderDetailsFull(token, { chainId, orderId });
    const order = details.order ?? null;
    if (!order) return null;
    return {
      trackingUrl: order?.shipping?.shipment?.trackingUrl ?? null,
      awb: details.awb ?? null,
      stockxStatus: order?.currentStatus?.key ?? order?.status ?? null,
      checkoutType: order?.checkoutType ?? null,
      states: order?.states ?? null,
      estimatedDelivery: order?.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null,
      latestEstimatedDelivery: order?.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? null,
    };
  } catch {
    return null;
  }
}

async function resolveOrderId(orderIdOrRef: string) {
  const byId = await prisma.galaxusOrder.findUnique({
    where: { id: orderIdOrRef },
    include: { lines: true },
  });
  if (byId) return byId;
  return prisma.galaxusOrder.findUnique({
    where: { galaxusOrderId: orderIdOrRef },
    include: { lines: true },
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> }
) {
  try {
    const { orderId } = await params;
    const body = await request.json().catch(() => ({}));
    const token = String(body?.token ?? "").trim();
    if (!token) {
      return NextResponse.json({ ok: false, error: "StockX token is required" }, { status: 400 });
    }

    const order = await resolveOrderId(orderId);
    if (!order) {
      return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
    }

    if (
      shouldSkipGalaxusOrderForMatching({
        cancelledAt: (order as any).cancelledAt,
        archivedAt: (order as any).archivedAt,
        lines: order.lines ?? [],
      })
    ) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "order_fully_fulfilled_or_closed",
        results: [],
      });
    }

    const buyingCached = await getCachedStockxBuyingOrders(token, {
      first: 100,
      maxPages: Math.max(1, Math.min(8, Number(process.env.STOCKX_MATCH_PENDING_PAGES ?? "4"))),
      state: "PENDING",
    });
    console.log("[GALAXUS][STX][MATCH] buying list", {
      count: buyingCached.nodes.length,
      fromCache: buyingCached.fromCache,
      durationMs: buyingCached.durationMs,
    });
    const normalizedOrders = buyingCached.nodes.map(normalizeStockxOrder);

    const stockxClaimIndex = await buildStockxOrderClaimIndex({
      stockxOrderIds: normalizedOrders.map((o) => o.orderId),
      stockxOrderNumbers: normalizedOrders.map((o) => o.supplierOrderNumber),
    });
    const usedSupplierNumbers = new Set<string>(Array.from(stockxClaimIndex.byOrderNumber.keys()));
    const usedSupplierOrderIds = new Set<string>(Array.from(stockxClaimIndex.byOrderId.keys()));
    const availableSupplier = normalizedOrders.filter(
      (order) =>
        !usedSupplierNumbers.has(String(order.supplierOrderNumber ?? "").trim()) &&
        !usedSupplierOrderIds.has(String(order.orderId ?? "").trim())
    );

    // Units that already hold a buy. A LIVE one is never overwritten by a match from the pending list (that would
    // drop its buy and leave an extra pair); a cancelled / refunded one is free again and its unit is closed below.
    const slotRows: Array<{ galaxusOrderLineId: string; unitIndex: number; stockxOrderNumber: string | null; stockxOrderId: string | null; stockxStatus: string | null }> =
      await (prisma as any).galaxusStockxMatch
        .findMany({
          where: { galaxusOrderId: order.id },
          select: { galaxusOrderLineId: true, unitIndex: true, stockxOrderNumber: true, stockxOrderId: true, stockxStatus: true },
        })
        .catch(() => []);
    const slotOf = new Map(slotRows.map((r) => [`${r.galaxusOrderLineId}:${r.unitIndex}`, r]));

    const results: any[] = [];

    for (const line of order.lines) {
      const qty = Math.max(Number(line.quantity ?? 1), 1);
      const whSkip = galaxusLineWarehouseStockHint(line);
      // THE / NER / GLD / McQueen bulk — never auto-match to StockX buys.
      if (isCrocsLightningMcQueenLine(line)) {
        for (let unitIndex = 0; unitIndex < qty; unitIndex++) {
          results.push({
            lineId: line.id,
            unitIndex,
            status: "skipped",
            reason: "crocs_lightning_mcqueen_not_stockx",
          });
        }
        continue;
      }
      if (whSkip) {
        const reason =
          whSkip === "MAISON"
            ? "supplier_sku_THE_"
            : whSkip === "NER_STOCK"
              ? "supplier_sku_NER_"
              : "supplier_GLD_golden";
        for (let unitIndex = 0; unitIndex < qty; unitIndex++) {
          results.push({
            lineId: line.id,
            unitIndex,
            status: "skipped",
            reason,
          });
        }
        continue;
      }
      const resolvedSupplierVariantId = await resolveSupplierVariantIdForGalaxusLine(line).catch(
        () => null
      );
      const variantId = resolvedSupplierVariantId
        ? resolvedSupplierVariantId.replace(/^stx_/i, "")
        : null;
      for (let unitIndex = 0; unitIndex < qty; unitIndex++) {
        const slot = slotOf.get(`${line.id}:${unitIndex}`);
        if (slot && linkedBuyBlocksNewPurchase(slot)) {
          results.push({ lineId: line.id, unitIndex, status: "skipped", reason: "unit_already_linked", stockxOrderNumber: slot.stockxOrderNumber });
          continue;
        }
        const candidates = variantId
          ? availableSupplier.filter(
              (s) =>
                s.productVariantId === variantId &&
                !usedSupplierNumbers.has(String(s.supplierOrderNumber ?? "").trim()) &&
                !usedSupplierOrderIds.has(String(s.orderId ?? "").trim())
            )
          : [];

        let match = null as any;
        if (candidates.length > 0) {
          const orderDate =
            typeof order.orderDate === "string"
              ? order.orderDate
              : order.orderDate
              ? new Date(order.orderDate).toISOString()
              : new Date().toISOString();
          const scored = candidates
            .map((c) => ({
              order: c,
              timeDiff: computeTimeDiffHours(orderDate, c.purchaseDate),
              isCausal: isValidGalaxusStockxCausalBuy(orderDate, c.purchaseDate),
            }))
            .filter((c) => c.timeDiff != null && c.isCausal)
            .sort((a, b) => (a.timeDiff ?? 0) - (b.timeDiff ?? 0));
          if (scored.length > 0) {
            match = {
              supplierOrder: scored[0].order,
              score: 999,
              confidence: "high",
              reasons: ["VARIANT_ID"],
              timeDiffHours: scored[0].timeDiff ?? null,
            };
          }
        }

        if (!match) {
          const item = buildLineItem(order, line);
          const result = matchShopifyToSupplier(item, availableSupplier, usedSupplierNumbers);
          match = result.bestMatch;
        }

        if (!match?.supplierOrder?.supplierOrderNumber) {
          results.push({ lineId: line.id, unitIndex, status: "unmatched" });
          continue;
        }

        const matchedOrderNumber = String(match.supplierOrder.supplierOrderNumber ?? "").trim();
        const matchedOrderId = String(match.supplierOrder.orderId ?? "").trim();
        const matchedPurchaseDate = String(match.supplierOrder.purchaseDate ?? "").trim();
        const orderDateIso =
          typeof order.orderDate === "string"
            ? order.orderDate
            : order.orderDate
              ? new Date(order.orderDate).toISOString()
              : "";
        if (
          orderDateIso &&
          matchedPurchaseDate &&
          !isValidGalaxusStockxCausalBuy(orderDateIso, matchedPurchaseDate)
        ) {
          results.push({
            lineId: line.id,
            unitIndex,
            status: "skipped",
            reason: "stockx_purchase_before_galaxus_sale",
            stockxOrderNumber: matchedOrderNumber || null,
          });
          continue;
        }
        if (
          (matchedOrderNumber && usedSupplierNumbers.has(matchedOrderNumber)) ||
          (matchedOrderId && usedSupplierOrderIds.has(matchedOrderId))
        ) {
          results.push({
            lineId: line.id,
            unitIndex,
            status: "skipped",
            reason: "stockx_order_already_linked",
          });
          continue;
        }
        if (matchedOrderNumber) usedSupplierNumbers.add(matchedOrderNumber);
        if (matchedOrderId) usedSupplierOrderIds.add(matchedOrderId);

        const tracking =
          match.supplierOrder.chainId && match.supplierOrder.orderId
            ? await fetchTrackingDetails(token, match.supplierOrder.chainId, match.supplierOrder.orderId)
            : null;

        const matchReasons = Array.isArray(match.reasons) ? match.reasons : [];
        const matchType = matchReasons.includes("VARIANT_ID") ? "VARIANT_ID" : "NAME_SIZE_TIME";

        const payload = {
          galaxusOrderId: order.id,
          galaxusOrderRef: order.galaxusOrderId ?? null,
          galaxusOrderDate: order.orderDate ? new Date(order.orderDate) : null,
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
          stockxChainId: match.supplierOrder.chainId || null,
          stockxOrderId: match.supplierOrder.orderId || null,
          stockxOrderNumber: match.supplierOrder.supplierOrderNumber,
          stockxVariantId: match.supplierOrder.productVariantId || null,
          stockxProductName: match.supplierOrder.productTitle || null,
          stockxSkuKey: match.supplierOrder.skuKey || null,
          stockxSizeEU: match.supplierOrder.sizeEU || null,
          stockxPurchaseDate: match.supplierOrder.purchaseDate
            ? new Date(match.supplierOrder.purchaseDate)
            : null,
          stockxAmount: match.supplierOrder.offerAmount ?? null,
          stockxCurrencyCode: match.supplierOrder.currencyCode ?? null,
          stockxStatus: tracking?.stockxStatus ?? match.supplierOrder.statusKey ?? null,
          stockxEstimatedDelivery: tracking?.estimatedDelivery
            ? new Date(tracking.estimatedDelivery)
            : null,
          stockxLatestEstimatedDelivery: tracking?.latestEstimatedDelivery
            ? new Date(tracking.latestEstimatedDelivery)
            : null,
          stockxAwb: tracking?.awb ?? null,
          stockxTrackingUrl: tracking?.trackingUrl ?? null,
          stockxCheckoutType: tracking?.checkoutType ?? match.supplierOrder.stockxCheckoutType ?? null,
          stockxStates: tracking?.states ?? match.supplierOrder.stockxStates ?? null,
          matchConfidence: match.confidence ?? null,
          matchScore: match.score ?? null,
          matchType,
          matchReasons: JSON.stringify(matchReasons),
          timeDiffHours: match.timeDiffHours ?? null,
        };

        const saved = await (prisma as any).galaxusStockxMatch.upsert({
          where: { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: line.id, unitIndex } },
          update: {
            ...payload,
            updatedAt: new Date(),
          },
          create: payload,
        });
        // The cancelled / refunded buy this one replaces no longer counts as a bought unit.
        if (slot?.stockxOrderNumber) {
          await closeStxUnitsQuiet({
            status: slot.stockxStatus,
            stockxOrderNumbers: [slot.stockxOrderNumber],
            stockxOrderIds: [slot.stockxOrderId],
          });
        }
        registerStockxOrderClaim(stockxClaimIndex, {
          channel: "galaxus",
          matchId: String(saved.id ?? `${line.id}:${unitIndex}`),
          stockxOrderId: matchedOrderId || null,
          stockxOrderNumber: matchedOrderNumber || null,
        });

        results.push({
          lineId: line.id,
          unitIndex,
          status: "matched",
          stockxOrderNumber: saved.stockxOrderNumber,
        });
      }
    }

    return NextResponse.json({
      ok: true,
      galaxusOrderId: order.galaxusOrderId,
      matched: results.filter((r) => r.status === "matched").length,
      unmatched: results.filter((r) => r.status !== "matched").length,
      results,
    });
  } catch (error: any) {
    console.error("[GALAXUS][STX][MATCH] Failed:", error);
    return NextResponse.json({ ok: false, error: error?.message ?? "Match failed" }, { status: 500 });
  }
}
