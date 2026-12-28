import { pickOpenOrderMatch } from "@/app/lib/pickOpenOrderMatch";
import { fixSwappedUpsCode } from "@/app/scan/swappedKeyboard";
import { withCatalogImages } from "@/lib/orderbook/images";
import { equivalentGtins } from "@/lib/barcodeAlias";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import {
  awbLookupCandidates,
  findStockxInboundHomeRouteByCode,
  findStockxInboundHomeRouteByShopifyOrderName,
  normalizeInboundHomeAwb,
} from "@/app/lib/stockxInboundHomeRoutes";
import { fetchOrderFulfillmentMap, fetchOrderShippingInfo } from "@/lib/shopifyFulfillment";
import { listOpenSiblingLines, listAllOpenUnits } from "@/lib/shopifyOrderOpenSiblings";
import {
  decideFulfillUnitSelection,
  type FulfillOpenUnit,
} from "@/lib/shopifyFulfillUnitSelection";
import { getStxLinkStatusForOrder } from "@/galaxus/stx/purchaseUnits";
import { buildScanDemoScanPayload, resolveScanDemoChannel } from "@/lib/scanFulfillmentDemo";
import {
  recordWarehouseScanMiss,
  WAREHOUSE_SCAN_MISS_RETENTION_DAYS,
} from "@/lib/warehouseScanMiss";
import { resolveGtinFallback } from "@/app/api/scan-awb/gtinFallback";
import {
  catalogSkuHitIndexes,
  resolveCatalogSkuHits,
} from "@/app/api/scan-awb/catalogSkuLookup";
import {
  isShopifyOrderMatchFresh,
  shopifyMatchMinCreatedAt,
} from "@/app/lib/shopifyMatchEligibility";
import {
  findStockxInboundPackageByAwb,
  upsertStockxInboundPackage,
} from "@/app/lib/stockxInboundPackages";
import { resolveVerifiedShopifyAwbFallback } from "@/app/lib/shopifyOpenLineCandidates";
import type { OpenShopifyLineCandidate } from "@/app/lib/shopifyAwbFallback";
import { resolveScannedAwbViaStockxLive } from "@/galaxus/stx/scanLiveAwbResolve";
import { galaxusScanDisplayRecipient } from "@/lib/swissPostRecipient";
import { listGalaxusDirectOpenUnits } from "@/lib/galaxusDirectOpenUnits";
import { loadShopifyOpenUnitProcurement } from "@/lib/shopifyOpenUnitProcurement";
import { expandGtinCandidates } from "@/lib/gtinCandidates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ScanStatus = "FOUND" | "NOT_FOUND" | "UNMATCHED" | "ERROR";

async function enrichOrderMatchFromShopify(match: {
  shopifyOrderId: string;
  shopifyLineItemId: string | null;
  shopifyProductTitle: string | null;
  shopifySizeEU: string | null;
  shopifySku: string | null;
}) {
  try {
    const [orderInfo, fulfillmentMap] = await Promise.all([
      fetchOrderShippingInfo(match.shopifyOrderId),
      fetchOrderFulfillmentMap(match.shopifyOrderId),
    ]);
    if (!orderInfo) return null;

    const addr = orderInfo.shippingAddress;
    const labelAddr = orderInfo.labelShippingAddress ?? null;
    const composedName =
      [orderInfo.customer?.firstName, orderInfo.customer?.lastName].filter(Boolean).join(" ").trim() ||
      String(orderInfo.customer?.displayName ?? "").trim() ||
      [addr?.firstName, addr?.lastName].filter(Boolean).join(" ").trim() ||
      (addr?.name || "").trim() ||
      null;

    const lineNodes = orderInfo.lineItems?.nodes ?? [];
    const targetId = match.shopifyLineItemId;
    const li =
      (targetId ? lineNodes.find((n) => n.id === targetId) : undefined) || lineNodes[0] || null;

    const toAddrPayload = (a: typeof addr) =>
      a
        ? {
            address1: a.address1 ?? null,
            address2: a.address2 ?? null,
            zip: a.zip ?? null,
            city: a.city ?? null,
            province: a.province ?? null,
            country: (a.country || a.countryCodeV2) ?? null,
            company: a.company ?? null,
            name: a.name ?? null,
          }
        : null;

    const openSiblingLines = fulfillmentMap.order
      ? listOpenSiblingLines({
          orderLineItems: lineNodes,
          fulfillmentOrders: fulfillmentMap.order.fulfillmentOrders.nodes,
          scannedLineItemId: targetId,
        })
      : [];

    const baseOpenUnits: FulfillOpenUnit[] = fulfillmentMap.order
      ? listAllOpenUnits({
          orderLineItems: lineNodes,
          fulfillmentOrders: fulfillmentMap.order.fulfillmentOrders.nodes,
        }).map((u) => ({
          ...u,
          isScannedLine: Boolean(targetId && u.lineItemId === targetId),
        }))
      : [];
    const unitSelection = decideFulfillUnitSelection(baseOpenUnits);
    // Multi-product order: show where each other pair is (StockX status / ETA / local stock).
    const procurementByLine =
      baseOpenUnits.length > 1
        ? await loadShopifyOpenUnitProcurement(
            match.shopifyOrderId,
            baseOpenUnits.map((u) => u.lineItemId)
          ).catch(() => new Map())
        : new Map();
    const openUnits = baseOpenUnits.map((u) => ({
      ...u,
      size: u.variantTitle ?? null,
      procurement: procurementByLine.get(u.lineItemId) ?? [],
    }));

    return {
      openSiblingLines,
      hasOtherOpenProducts: openSiblingLines.length > 0,
      openUnits,
      unitSelection,
      customer: {
        name: composedName,
        email: orderInfo.email ?? null,
        phone: orderInfo.phone || addr?.phone || null,
        shippingAddress: toAddrPayload(addr),
      },
      shipToStore: Boolean(orderInfo.shipToStore),
      isStorePickup: Boolean(orderInfo.isStorePickup),
      pickupLabel: orderInfo.pickup?.label ?? null,
      pickupLocation: orderInfo.pickup?.locationName ?? null,
      labelShippingAddress: toAddrPayload(labelAddr),
      lineItem: li
        ? {
            title: li.title,
            variantTitle: li.variantTitle,
            sku: li.sku || li.variantSku || null,
            quantity: li.quantity,
          }
        : {
            title: match.shopifyProductTitle,
            variantTitle: match.shopifySizeEU,
            sku: match.shopifySku,
            quantity: 1,
          },
      shopifyOrder: {
        name: orderInfo.name,
        customerLocale: orderInfo.customerLocale ?? null,
        paymentGatewayNames: orderInfo.paymentGatewayNames ?? [],
        shippingLines: (orderInfo.shippingLines || [])
          .filter((s) => !s.isRemoved)
          .map((s) => `${s.title} (${s.amount} ${s.currencyCode})`),
        lineItems: lineNodes.map((n) => ({
          id: n.id,
          title: n.title,
          name: n.name ?? null,
          quantity: n.quantity,
          sku: n.sku || n.variantSku || null,
          variantTitle: n.variantTitle,
        })),
      },
    };
  } catch (err) {
    console.error("[SCAN-AWB] Shopify enrich failed:", err);
    return null;
  }
}

const normalizeCode = (code?: string | null) => normalizeInboundHomeAwb(code);

/** Carrier tracking shapes worth a live StockX lookup; excludes EAN/UPC lengths and typed SKUs. */
function looksLikeCarrierTracking(raw: string): boolean {
  const compact = String(raw ?? "").replace(/\s+/g, "").toUpperCase();
  if (/^\d+$/.test(compact)) {
    return compact.length >= 9 && ![12, 13, 14].includes(compact.length);
  }
  return (
    /^1Z[0-9A-Z]{16}$/.test(compact) ||
    /^JJD\d{10,}$/.test(compact) ||
    /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(compact)
  );
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const list = searchParams.get("list");
    const misses = searchParams.get("misses");
    const limit = Math.min(Number(searchParams.get("limit") || 500), 2000);

    if (misses === "1") {
      const daysRaw = Number(searchParams.get("days") || WAREHOUSE_SCAN_MISS_RETENTION_DAYS);
      const days = Number.isFinite(daysRaw)
        ? Math.min(WAREHOUSE_SCAN_MISS_RETENTION_DAYS, Math.max(1, Math.floor(daysRaw)))
        : WAREHOUSE_SCAN_MISS_RETENTION_DAYS;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const take = Math.min(Number(searchParams.get("limit") || 200), 500);

      const rows = await prisma.warehouseScanMiss.findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: "desc" },
        take,
        select: {
          id: true,
          rawCode: true,
          normalizedAwb: true,
          lookupCandidates: true,
          status: true,
          errorMessage: true,
          scanSessionKey: true,
          createdAt: true,
        },
      });

      return NextResponse.json({
        ok: true,
        days,
        retentionDays: WAREHOUSE_SCAN_MISS_RETENTION_DAYS,
        count: rows.length,
        items: rows,
      });
    }

    if (list !== "1") {
      return NextResponse.json(
        { error: "Missing list=1 or misses=1 parameter" },
        { status: 400 }
      );
    }

    const rows = await prisma.orderMatch.findMany({
      where: {
        stockxAwb: { not: null },
      },
      select: {
        stockxAwb: true,
        stockxTrackingUrl: true,
        shopifyOrderName: true,
        shopifyOrderId: true,
        shopifyCreatedAt: true,
      },
      orderBy: {
        
        shopifyCreatedAt: "desc",
      },
      take: limit,
    });

    type AwbRow = {
      stockxAwb: string | null;
      stockxTrackingUrl: string | null;
      shopifyOrderName: string;
      shopifyOrderId: string;
      shopifyCreatedAt: Date | null;
    };

    const items = (rows as AwbRow[])
      .filter((r: AwbRow) => r.stockxAwb)
      .map((r: AwbRow) => ({
        awb: r.stockxAwb as string,
        shopifyOrderName: r.shopifyOrderName,
        shopifyOrderId: r.shopifyOrderId,
        shopifyCreatedAt: r.shopifyCreatedAt,
        trackingUrl: r.stockxTrackingUrl || null,
      }));

    return NextResponse.json({ ok: true, count: items.length, items });
  } catch (error: any) {
    console.error("[SCAN-AWB] List error:", error);
    return NextResponse.json(
      { error: "Failed to fetch AWB list", details: error.message },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  let rawCleanForLog = "";
  let scanSessionKeyForLog: string | null = null;
  const userAgent = req.headers.get("user-agent");

  try {
    const body = await req.json().catch(() => ({}));
    const rawCode = body?.code;
    const scanSessionKey = String(body?.scanSessionKey ?? "").trim() || null;
    scanSessionKeyForLog = scanSessionKey;
    const rawClean = fixSwappedUpsCode(String(rawCode ?? "").trim());
    rawCleanForLog = rawClean;
    // Include DHL JJD→10-digit AWB variants; StockX stores the short AWB, scanners often send JJD…
    const awbCandidates = awbLookupCandidates(rawClean);
    const awb = normalizeCode(rawClean) || awbCandidates[0] || "";
    const trackingUrlFilters = awbCandidates.map((candidate) => ({
      stockxTrackingUrl: { contains: candidate, mode: "insensitive" as const },
    }));
    const stockxOrderFilters = awbCandidates.map((candidate) => ({
      stockxOrderNumber: { contains: candidate, mode: "insensitive" as const },
    }));

    if (!awb) {
      if (rawClean) {
        void recordWarehouseScanMiss({
          rawCode: rawClean,
          normalizedAwb: null,
          lookupCandidates: awbCandidates,
          status: "UNMATCHED",
          errorMessage: "Missing code",
          scanSessionKey,
          userAgent,
        });
      }
      return NextResponse.json(
        { ok: false, status: "UNMATCHED", awb: "", match: null, error: { message: "Missing code" } },
        { status: 400 }
      );
    }

    const demoChannel = resolveScanDemoChannel(rawClean || awb);
    if (demoChannel) {
      return NextResponse.json(buildScanDemoScanPayload(demoChannel), { status: 200 });
    }

    // A product barcode (8-14 digits) is resolved while the AWB lookups run, not after them: the two do not depend
    // on each other, and the answer is only used when no shipment matched. (Measured on the server: ~1.5 s for a GTIN
    // scan, most of it this chain.)
    // Only the 12-14 digit barcodes (UPC / EAN / ITF-14): 8-11 digit codes are mostly carrier AWBs and must not cost a Shopify lookup.
    const earlyGtinCandidates = Array.from(new Set(awbCandidates.filter((candidate) => /^\d{12,14}$/.test(candidate))));
    const earlyGtin = earlyGtinCandidates.length
      ? (async () => {
          const pairCodes = await equivalentGtins(prisma, expandGtinCandidates(earlyGtinCandidates));
          const fallback = pairCodes.length > 0 ? await resolveGtinFallback(pairCodes) : null;
          return { key: earlyGtinCandidates.join("|"), pairCodes, fallback };
        })().catch((err: unknown) => {
          console.warn("[SCAN-AWB] early GTIN lookup failed:", err instanceof Error ? err.message : err);
          return null;
        })
      : null;

    let inboundHomeRoute = await findStockxInboundHomeRouteByCode(rawClean || awb);

    // Look for a match by AWB / StockX order # / tracking URL.
    // Also search warehouse shipments (Galaxus + Decathlon) so a scanned Swiss Post
    // AWB still tells us which order the parcel belongs to even when there is no
    // StockX match on the direct-delivery tables.
    // Also check StxPurchaseUnit so we can identify AWBs that are inbound StockX
    // parcels destined for a Galaxus warehouse pair — those must NOT trigger
    // Shopify auto-fulfill (would print a wrong customer label from a stale
    // OrderMatch row that shares the same AWB).
    const [
      shopifyMatchRows,
      decathlonMatch,
      galaxusMatch,
      galaxusWarehouseShipment,
      decathlonWarehouseShipment,
      stxPurchaseUnit,
      outsideBuy,
    ] = await Promise.all([
      // One parcel may carry several pairs for several orders (shared AWB): read them all, pick the one that waits.
      prisma.orderMatch.findMany({
        take: 25,
        orderBy: { shopifyCreatedAt: "asc" },
        where: {
          AND: [
            {
              OR: [
                { stockxAwb: { in: awbCandidates } },
                ...trackingUrlFilters,
                ...stockxOrderFilters,
              ],
            },
            { shopifyCreatedAt: { gte: shopifyMatchMinCreatedAt() } },
          ],
        },
        select: {
          shopifyOrderId: true,
          shopifyOrderName: true,
          shopifyLineItemId: true,
          matchConfidence: true,
          matchScore: true,
          stockxAwb: true,
          stockxTrackingUrl: true,
          shopifyProductTitle: true,
          shopifySizeEU: true,
          shopifySku: true,
          shopifyTotalPrice: true,
          shopifyCreatedAt: true,
        },
      }),
      prisma.decathlonStockxMatch.findFirst({
        where: {
          OR: [
            { stockxAwb: { in: awbCandidates } },
            ...trackingUrlFilters,
            ...stockxOrderFilters,
          ],
        },
        select: {
          id: true,
          decathlonOrderId: true,
          decathlonOrderLineId: true,
          decathlonQuantity: true,
          line: {
            select: {
              id: true,
              orderLineId: true,
            },
          },
          order: {
            select: {
              id: true,
              orderId: true,
              orderNumber: true,
              orderState: true,
            },
          },
        },
      }),
      prisma.galaxusStockxMatch.findFirst({
        where: {
          OR: [
            { stockxAwb: { in: awbCandidates } },
            ...trackingUrlFilters,
            ...stockxOrderFilters,
          ],
        },
        select: {
          id: true,
          galaxusOrderId: true,
          // Scanned AWB → this specific line. Scan must ship only this pair.
          galaxusOrderLineId: true,
          order: {
            select: {
              id: true,
              galaxusOrderId: true,
              orderNumber: true,
              deliveryType: true,
              physicalDeliveryNoteRequired: true,
              shipments: {
                select: {
                  id: true,
                  delrSentAt: true,
                  delrStatus: true,
                  trackingNumber: true,
                },
              },
            },
          },
        },
      }),
      prisma.shipment.findFirst({
        where: {
          trackingNumber: { in: awbCandidates },
        },
        select: {
          id: true,
          orderId: true,
          trackingNumber: true,
          status: true,
          deliveryType: true,
          packageType: true,
          shippedAt: true,
          delrStatus: true,
          delrSentAt: true,
          carrierFinal: true,
          carrierRaw: true,
          labelPdfUrl: true,
          order: {
            select: {
              id: true,
              galaxusOrderId: true,
              orderNumber: true,
              deliveryType: true,
              physicalDeliveryNoteRequired: true,
              recipientName: true,
              recipientCity: true,
              recipientPostalCode: true,
              recipientCountryCode: true,
              customerName: true,
              customerCity: true,
              customerPostalCode: true,
              customerCountryCode: true,
              referencePerson: true,
              shipments: {
                select: {
                  id: true,
                  delrSentAt: true,
                  delrStatus: true,
                  trackingNumber: true,
                },
              },
            },
          },
        },
      }),
      prisma.decathlonShipment.findFirst({
        where: {
          trackingNumber: { in: awbCandidates },
        },
        select: {
          id: true,
          orderId: true,
          trackingNumber: true,
          carrierRaw: true,
          carrierFinal: true,
          shippedAt: true,
          labelGeneratedAt: true,
          partnerKey: true,
          order: {
            select: {
              id: true,
              orderId: true,
              orderNumber: true,
              orderState: true,
            },
          },
        },
      }),
      prisma.stxPurchaseUnit.findFirst({
        where: {
          cancelledAt: null,
          OR: [
            { awb: { in: awbCandidates } },
            ...awbCandidates.map((candidate) => ({
              manualTrackingRaw: { contains: candidate, mode: "insensitive" as const },
            })),
          ],
        },
        select: {
          id: true,
          galaxusOrderId: true,
          gtin: true,
          supplierVariantId: true,
          stockxOrderNumber: true,
          awb: true,
          etaMin: true,
          etaMax: true,
        },
      }),
      // A pair bought outside StockX (GOAT, another shop) for a Galaxus order: its parcel is known here only.
      prisma.galaxusExternalBuy.findFirst({
        where: { cancelledAt: null, trackingNumber: { in: awbCandidates } },
        select: {
          id: true,
          supplierKey: true,
          supplierOrderNumber: true,
          trackingNumber: true,
          etaMin: true,
          etaMax: true,
          order: { select: { galaxusOrderId: true } },
          orderLine: { select: { gtin: true, supplierVariantId: true } },
        },
      }),
    ]);
    const stxInboundBuyUnit =
      stxPurchaseUnit ??
      (outsideBuy
        ? {
            id: outsideBuy.id,
            galaxusOrderId: outsideBuy.order.galaxusOrderId,
            gtin: outsideBuy.orderLine.gtin,
            supplierVariantId: outsideBuy.orderLine.supplierVariantId,
            stockxOrderNumber: `${outsideBuy.supplierKey}-${outsideBuy.supplierOrderNumber}`,
            awb: outsideBuy.trackingNumber,
            etaMin: outsideBuy.etaMin,
            etaMax: outsideBuy.etaMax,
          }
        : null);

    const match = await (async () => {
      if (shopifyMatchRows.length <= 1) return shopifyMatchRows[0] ?? null;
      const ids = [...new Set(shopifyMatchRows.map((r) => r.shopifyOrderId))];
      const [fulfilled, cancelled] = await Promise.all([
        prisma.shopifyFulfillmentRecord.findMany({ where: { shopifyOrderId: { in: ids } }, select: { shopifyOrderId: true } }),
        prisma.shopifyOrder.findMany({
          where: { shopifyOrderId: { in: ids }, OR: [{ cancelledAt: { not: null } }, { financialStatus: { in: ["REFUNDED", "VOIDED"] } }] },
          select: { shopifyOrderId: true },
        }),
      ]);
      const closed = new Set([...fulfilled, ...cancelled].map((r) => r.shopifyOrderId));
      return pickOpenOrderMatch(shopifyMatchRows, closed);
    })();

    if (!inboundHomeRoute && match?.shopifyOrderName) {
      inboundHomeRoute = await findStockxInboundHomeRouteByShopifyOrderName(match.shopifyOrderName);
    }

    // If the scanned AWB belongs to a StockX buy that funds a still-open Galaxus
    // warehouse order, load the parent order so we can (a) tell the operator
    // where the incoming parcel is going and (b) suppress Shopify auto-fulfill
    // driven by any stale `OrderMatch` row that happens to share the same AWB.
    let stxInboundBuy: {
      openUnits?: Awaited<ReturnType<typeof listGalaxusDirectOpenUnits>>["openUnits"];
      unitSelection?: Awaited<ReturnType<typeof listGalaxusDirectOpenUnits>>["unitSelection"] | null;
      unitId: string;
      galaxusOrderDbId: string | null;
      galaxusOrderId: string | null;
      galaxusOrderNumber: string | null;
      stockxOrderNumber: string | null;
      awb: string | null;
      gtin: string | null;
      lineId: string | null;
      deliveryType: string | null;
      isDirectDelivery: boolean;
      isWarehouse: boolean;
      orderCancelledAt: string | null;
    } | null = null;
    if (stxInboundBuyUnit) {
      const parent = await prisma.galaxusOrder.findFirst({
        where: { galaxusOrderId: stxInboundBuyUnit.galaxusOrderId },
        select: {
          id: true,
          galaxusOrderId: true,
          orderNumber: true,
          deliveryType: true,
          cancelledAt: true,
          lines: {
            select: { id: true, gtin: true, providerKey: true, closedAt: true },
          },
        },
      });
      const deliveryTypeRaw = String(parent?.deliveryType ?? "").toLowerCase();
      const isDirect = deliveryTypeRaw === "direct_delivery";
      const unitGtin = String(stxInboundBuyUnit.gtin ?? "").trim();
      // An open line with this pair's EAN first: a line Galaxus closed only matches when no open one wants the pair.
      const byOpenFirst = [...(parent?.lines ?? [])].sort((a, b) => Number(Boolean(a.closedAt)) - Number(Boolean(b.closedAt)));
      const matchedLine =
        byOpenFirst.find((l) => String(l.gtin ?? "").trim() === unitGtin) ??
        byOpenFirst.find((l) => String(l.providerKey ?? "").trim() === unitGtin) ??
        null;
      const stxDirectOpen =
        isDirect && parent?.id
          ? await listGalaxusDirectOpenUnits({
              orderDbId: parent.id,
              scannedLineId: matchedLine?.id ?? null,
            }).catch(() => null)
          : null;
      stxInboundBuy = {
        openUnits: stxDirectOpen?.openUnits ?? [],
        unitSelection: stxDirectOpen?.unitSelection ?? null,
        unitId: stxInboundBuyUnit.id,
        galaxusOrderDbId: parent?.id ?? null,
        galaxusOrderId: parent?.galaxusOrderId ?? stxInboundBuyUnit.galaxusOrderId ?? null,
        galaxusOrderNumber: parent?.orderNumber ?? null,
        stockxOrderNumber: stxInboundBuyUnit.stockxOrderNumber ?? null,
        awb: stxInboundBuyUnit.awb ?? null,
        gtin: unitGtin || null,
        lineId: matchedLine?.id ?? null,
        deliveryType: parent?.deliveryType ?? null,
        isDirectDelivery: isDirect,
        isWarehouse: !isDirect && Boolean(parent),
        // A line Galaxus closed on a live order is as cancelled as the order: the pair is not for it.
        orderCancelledAt: parent?.cancelledAt ? parent.cancelledAt.toISOString() : matchedLine?.closedAt ? matchedLine.closedAt.toISOString() : null,
      };
    }

    // Suppress the Shopify OrderMatch when the AWB is really an inbound StockX
    // parcel for a Galaxus buy. Otherwise a stale OrderMatch row sharing the AWB
    // would auto-fulfill the wrong Shopify order.
    let shouldSuppressShopifyMatch = Boolean(
      stxInboundBuy && !stxInboundBuy.orderCancelledAt
    );
    // Also drop fulfilled / too-old Shopify OrderMatches (AWB reuse / stale links).
    if (!shouldSuppressShopifyMatch && match?.shopifyOrderId) {
      if (!isShopifyOrderMatchFresh(match.shopifyCreatedAt)) {
        shouldSuppressShopifyMatch = true;
      } else {
        const [alreadyFulfilled, cancelled] = await Promise.all([
          prisma.shopifyFulfillmentRecord.findFirst({
            where: { shopifyOrderId: match.shopifyOrderId },
            select: { shopifyOrderId: true },
          }),
          prisma.shopifyOrder.findFirst({
            where: { shopifyOrderId: match.shopifyOrderId, OR: [{ cancelledAt: { not: null } }, { financialStatus: { in: ["REFUNDED", "VOIDED"] } }] },
            select: { shopifyOrderId: true },
          }),
        ]);
        if (alreadyFulfilled || cancelled) shouldSuppressShopifyMatch = true;
      }
    }
    const effectiveMatch = shouldSuppressShopifyMatch ? null : match;

    // AWB without pre-link: match last inbound packages → open Shopify lines
    // (exact SKU + size + causal). Ambiguous → operator confirms.
    let shopifyAwbFallback: {
      status: "exact" | "ambiguous" | "none";
      reason?: string;
      candidates?: OpenShopifyLineCandidate[];
      package?: {
        awb: string;
        sku: string | null;
        sizeEU: string | null;
        productName: string | null;
        purchaseDate: string | null;
        stockxOrderNumber: string | null;
        stockxAccountKey: string | null;
      };
    } | null = null;
    let fallbackMatchRow: typeof match = null;

    if (!effectiveMatch && !stxInboundBuy && awbCandidates.length > 0) {
      const pkg =
        (await findStockxInboundPackageByAwb(awbCandidates[0])) ||
        (await findStockxInboundPackageByAwb(awb));
      if (pkg?.sku) {
        const resolved = await resolveVerifiedShopifyAwbFallback({
          awb: String(pkg.awb),
          sku: pkg.sku,
          sizeEU: pkg.sizeEU,
          productName: pkg.productName,
          purchaseDate: pkg.purchaseDate,
          stockxOrderNumber: pkg.stockxOrderNumber ?? null,
          stockxAccountKey: pkg.stockxAccountKey,
        });
        shopifyAwbFallback = {
          status: resolved.status,
          reason: resolved.reason,
          candidates:
            resolved.status === "ambiguous"
              ? resolved.candidates
              : resolved.status === "exact"
                ? [resolved.candidate]
                : [],
          package: {
            awb: String(pkg.awb),
            sku: pkg.sku ?? null,
            sizeEU: pkg.sizeEU ?? null,
            productName: pkg.productName ?? null,
            purchaseDate: pkg.purchaseDate ? new Date(pkg.purchaseDate).toISOString() : null,
            stockxOrderNumber: pkg.stockxOrderNumber ?? null,
            stockxAccountKey: pkg.stockxAccountKey ?? null,
          },
        };
        if (resolved.status === "exact") {
          const c = resolved.candidate;
          await prisma.orderMatch
            .updateMany({
              where: {
                shopifyLineItemId: c.shopifyLineItemId,
                OR: [{ stockxAwb: null }, { stockxAwb: "" }],
              },
              data: { stockxAwb: String(pkg.awb) },
            })
            .catch(() => null);
          await upsertStockxInboundPackage({
            awb: String(pkg.awb),
            sku: pkg.sku,
            sizeEU: pkg.sizeEU,
            productName: pkg.productName,
            purchaseDate: pkg.purchaseDate,
            stockxAccountKey: pkg.stockxAccountKey,
            channelHint: "shopify",
          });
          fallbackMatchRow = await prisma.orderMatch.findFirst({
            where: { shopifyLineItemId: c.shopifyLineItemId },
          });
        }
      } else {
        shopifyAwbFallback = { status: "none" };
      }
    }

    const resolvedShopifyMatch = effectiveMatch || fallbackMatchRow;

    const hasShipmentMatch = Boolean(
      resolvedShopifyMatch ||
        decathlonMatch ||
        galaxusMatch ||
        inboundHomeRoute ||
        galaxusWarehouseShipment ||
        decathlonWarehouseShipment ||
        stxInboundBuy ||
        (shopifyAwbFallback && shopifyAwbFallback.status !== "none")
    );

    if (!hasShipmentMatch && body?._skipStockxLive !== true && looksLikeCarrierTracking(rawClean)) {
      const live = await resolveScannedAwbViaStockxLive(awbCandidates).catch((err: any) => {
        console.error("[SCAN-AWB] live StockX fallback crashed:", err?.message ?? err);
        return null;
      });
      console.log("[SCAN-AWB] live StockX fallback", { awb, ...live });
      if (live?.found) {
        const retry: NextResponse = await POST(
          new NextRequest(req.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(userAgent ? { "user-agent": userAgent } : {}),
            },
            body: JSON.stringify({ ...body, _skipStockxLive: true }),
          })
        );
        const retryJson: Record<string, unknown> = await retry.json().catch(() => ({}));
        return NextResponse.json({ ...retryJson, stockxLive: live }, { status: retry.status });
      }
    }

    // GTIN fallback: product barcode on the box (8–14 digit EAN/UPC/ITF14)
    // instead of shipping AWB. Also resolve catalog style SKUs (MW 3A03GS)
    // typed into /scan → SupplierVariant.supplierSku → GTIN.
    const gtinCandidates = Array.from(
      new Set(
        awbCandidates.filter(
          (candidate) => /^\d{8,14}$/.test(candidate) && candidate.length >= 8
        )
      )
    );

    if (
      !hasShipmentMatch &&
      gtinCandidates.length === 0 &&
      /[a-z]/i.test(rawClean) &&
      rawClean.length >= 2
    ) {
      const catalogHits = await resolveCatalogSkuHits(rawClean, 20);
      const { gtins } = catalogSkuHitIndexes(catalogHits);
      for (const g of gtins) {
        if (/^\d{8,14}$/.test(g) && !gtinCandidates.includes(g)) {
          gtinCandidates.push(g);
        }
      }
    }

    // Every barcode known for the same pair counts, learned or from the catalogue (lib/barcodeAlias.ts).
    // The early lookup answers when it ran for exactly these candidates (a style SKU adds candidates later: then it is done here).
    const early = !hasShipmentMatch && gtinCandidates.length > 0 && earlyGtin ? await earlyGtin : null;
    const useEarly = Boolean(early && early.key === gtinCandidates.join("|"));
    const pairCodes = useEarly
      ? early!.pairCodes
      : !hasShipmentMatch && gtinCandidates.length > 0
        ? await equivalentGtins(prisma, expandGtinCandidates(gtinCandidates))
        : [];
    const gtinFallback = useEarly ? early!.fallback : pairCodes.length > 0 ? await resolveGtinFallback(pairCodes) : null;

    const gtinPhoto = gtinFallback
      ? ((await withCatalogImages(prisma, pairCodes.map((gtin) => ({ imageUrl: null as string | null, gtin, sku: null })))).find((p) => p.imageUrl)?.imageUrl ?? null)
      : null;

    const hasAnyMatch = hasShipmentMatch || Boolean(gtinFallback);
    const status: ScanStatus = hasAnyMatch ? "FOUND" : "NOT_FOUND";

    let shopifyMatchPayload: Record<string, unknown> | null = null;
    if (resolvedShopifyMatch) {
      const match = resolvedShopifyMatch;
      const base = {
        shopifyOrderId: match.shopifyOrderId,
        shopifyOrderName: match.shopifyOrderName,
        shopifyLineItemId: match.shopifyLineItemId,
        matchConfidence: match.matchConfidence,
        matchScore: match.matchScore ? Number(match.matchScore) : null,
        customer: {
          name: null as string | null,
          email: null as string | null,
          phone: null as string | null,
          shippingAddress: {
            address1: null as string | null,
            address2: null as string | null,
            zip: null as string | null,
            city: null as string | null,
            province: null as string | null,
            country: null as string | null,
          },
        },
        lineItem: {
          title: match.shopifyProductTitle,
          variantTitle: match.shopifySizeEU,
          sku: match.shopifySku,
          quantity: 1,
        },
        trackingUrl: match.stockxTrackingUrl || null,
      };

      const enriched = await enrichOrderMatchFromShopify(match);
      if (enriched) {
        shopifyMatchPayload = {
          ...base,
          customer: enriched.customer,
          lineItem: enriched.lineItem,
          shopifyOrder: enriched.shopifyOrder,
          shipToStore: enriched.shipToStore,
          isStorePickup: enriched.isStorePickup,
          pickupLabel: enriched.pickupLabel,
          pickupLocation: enriched.pickupLocation,
          labelShippingAddress: enriched.labelShippingAddress,
          openSiblingLines: enriched.openSiblingLines,
          hasOtherOpenProducts: enriched.hasOtherOpenProducts,
          openUnits: enriched.openUnits,
          unitSelection: enriched.unitSelection,
        };
      } else {
        shopifyMatchPayload = base;
      }
    }

    let galaxusPayload: Record<string, unknown> | null = null;
    if (galaxusMatch) {
      const galaxusOrder = galaxusMatch.order;
      const linkStatus = galaxusOrder?.id
        ? await getStxLinkStatusForOrder(galaxusOrder.id).catch(() => null)
        : null;
      const shipments = galaxusOrder?.shipments ?? [];
      const alreadyFulfilled = shipments.some(
        (s) => Boolean(s.delrSentAt) || String(s.delrStatus ?? "").toUpperCase() === "UPLOADED"
      );
      const deliveryType = String(galaxusOrder?.deliveryType ?? "").toLowerCase();
      const galaxusOrderDbId = galaxusOrder?.id ?? galaxusMatch.galaxusOrderId ?? null;
      const isDirectGalaxus = deliveryType === "direct_delivery";
      // Multi-pair direct order: ship the full open-unit list (with procurement / ETA of the
      // pairs still on the way) so the scan page can ask which pairs go in this parcel.
      const directOpen =
        isDirectGalaxus && galaxusOrderDbId
          ? await listGalaxusDirectOpenUnits({
              orderDbId: galaxusOrderDbId,
              scannedLineId: galaxusMatch.galaxusOrderLineId ?? null,
            }).catch(() => null)
          : null;
      galaxusPayload = {
        matchId: galaxusMatch.id,
        orderId: galaxusOrder?.galaxusOrderId ?? null,
        orderDbId: galaxusOrderDbId,
        orderNumber: galaxusOrder?.orderNumber ?? null,
        // Pair the scanned AWB belongs to — required for partial Swiss Post label.
        lineId: galaxusMatch.galaxusOrderLineId ?? null,
        openUnits: directOpen?.openUnits ?? [],
        unitSelection: directOpen?.unitSelection ?? null,
        deliveryType: galaxusOrder?.deliveryType ?? null,
        isDirectDelivery: isDirectGalaxus,
        physicalDeliveryNoteRequired: Boolean(galaxusOrder?.physicalDeliveryNoteRequired),
        allLinked: linkStatus?.allLinked ?? null,
        alreadyFulfilled,
        trackingNumber:
          shipments.find((s) => String(s.trackingNumber ?? "").trim())?.trackingNumber ?? null,
        source: "galaxus_stockx_match" as const,
      };
    } else if (galaxusWarehouseShipment) {
      // Fallback: no StockX match, but the AWB is stored on a Galaxus warehouse
      // Shipment. Return the parent order so the operator can locate the parcel.
      const galaxusOrder = galaxusWarehouseShipment.order;
      const linkStatus = galaxusOrder?.id
        ? await getStxLinkStatusForOrder(galaxusOrder.id).catch(() => null)
        : null;
      const shipments = galaxusOrder?.shipments ?? [];
      const alreadyFulfilled = shipments.some(
        (s) => Boolean(s.delrSentAt) || String(s.delrStatus ?? "").toUpperCase() === "UPLOADED"
      );
      const deliveryType = String(galaxusOrder?.deliveryType ?? "").toLowerCase();
      galaxusPayload = {
        matchId: null,
        orderId: galaxusOrder?.galaxusOrderId ?? null,
        orderDbId: galaxusOrder?.id ?? galaxusWarehouseShipment.orderId ?? null,
        orderNumber: galaxusOrder?.orderNumber ?? null,
        deliveryType: galaxusOrder?.deliveryType ?? null,
        isDirectDelivery: deliveryType === "direct_delivery",
        physicalDeliveryNoteRequired: Boolean(galaxusOrder?.physicalDeliveryNoteRequired),
        allLinked: linkStatus?.allLinked ?? null,
        alreadyFulfilled,
        trackingNumber: galaxusWarehouseShipment.trackingNumber ?? null,
        source: "galaxus_warehouse_shipment" as const,
        warehouseShipment: {
          shipmentId: galaxusWarehouseShipment.id,
          status: galaxusWarehouseShipment.status ?? null,
          packageType: galaxusWarehouseShipment.packageType ?? null,
          shipmentDeliveryType: galaxusWarehouseShipment.deliveryType ?? null,
          shippedAt: galaxusWarehouseShipment.shippedAt ?? null,
          delrStatus: galaxusWarehouseShipment.delrStatus ?? null,
          delrSentAt: galaxusWarehouseShipment.delrSentAt ?? null,
          carrierFinal: galaxusWarehouseShipment.carrierFinal ?? null,
          carrierRaw: galaxusWarehouseShipment.carrierRaw ?? null,
          labelPdfUrl: galaxusWarehouseShipment.labelPdfUrl ?? null,
          recipient: galaxusOrder
            ? galaxusScanDisplayRecipient(galaxusOrder)
            : {
                name: null,
                city: null,
                postalCode: null,
                countryCode: null,
              },
        },
      };
    }

    // Prefer DB-canonical AWB so fulfill-from-awb exact lookup matches (UPS scanners often
    // return spaced / prefixed 1Z payloads that still matched via loose candidates).
    const canonicalAwb =
      (typeof match?.stockxAwb === "string" && match.stockxAwb.trim()) ||
      (typeof inboundHomeRoute?.stockxAwb === "string" && inboundHomeRoute.stockxAwb.trim()) ||
      (typeof galaxusWarehouseShipment?.trackingNumber === "string" &&
        galaxusWarehouseShipment.trackingNumber.trim()) ||
      (typeof decathlonWarehouseShipment?.trackingNumber === "string" &&
        decathlonWarehouseShipment.trackingNumber.trim()) ||
      awb;

    const response = {
      ok: hasAnyMatch,
      status,
      awb: canonicalAwb,
      match: shopifyMatchPayload,
      decathlon: decathlonMatch
        ? {
            matchId: decathlonMatch.id,
            orderId: decathlonMatch.order?.orderId ?? null,
            orderDbId: decathlonMatch.order?.id ?? decathlonMatch.decathlonOrderId ?? null,
            orderNumber: decathlonMatch.order?.orderNumber ?? null,
            orderState: decathlonMatch.order?.orderState ?? null,
            lineId: decathlonMatch.line?.id ?? decathlonMatch.decathlonOrderLineId ?? null,
            miraklOrderLineId: decathlonMatch.line?.orderLineId ?? null,
            quantity: Number(decathlonMatch.decathlonQuantity ?? 0) || 0,
            source: "decathlon_stockx_match" as const,
          }
        : decathlonWarehouseShipment
          ? {
              matchId: null,
              orderId: decathlonWarehouseShipment.order?.orderId ?? null,
              orderDbId:
                decathlonWarehouseShipment.order?.id ??
                decathlonWarehouseShipment.orderId ??
                null,
              orderNumber: decathlonWarehouseShipment.order?.orderNumber ?? null,
              orderState: decathlonWarehouseShipment.order?.orderState ?? null,
              lineId: null,
              miraklOrderLineId: null,
              quantity: 0,
              source: "decathlon_warehouse_shipment" as const,
              warehouseShipment: {
                shipmentId: decathlonWarehouseShipment.id,
                trackingNumber: decathlonWarehouseShipment.trackingNumber ?? null,
                carrierRaw: decathlonWarehouseShipment.carrierRaw ?? null,
                carrierFinal: decathlonWarehouseShipment.carrierFinal ?? null,
                shippedAt: decathlonWarehouseShipment.shippedAt ?? null,
                labelGeneratedAt: decathlonWarehouseShipment.labelGeneratedAt ?? null,
                partnerKey: decathlonWarehouseShipment.partnerKey ?? null,
              },
            }
          : null,
      galaxus: galaxusPayload,
      inboundHome: inboundHomeRoute
        ? {
            routeId: inboundHomeRoute.id,
            stockxOrderNumber: inboundHomeRoute.stockxOrderNumber,
            stockxAwb: inboundHomeRoute.stockxAwb,
            stockxTrackingUrl: inboundHomeRoute.stockxTrackingUrl,
          }
        : null,
      gtin: gtinFallback ? { ...gtinFallback, imageUrl: gtinPhoto } : null,
      stxInboundBuy,
      shopifyMatchSuppressed: shouldSuppressShopifyMatch,
      shopifyAwbFallback,
    };

    if (!hasAnyMatch) {
      void recordWarehouseScanMiss({
        rawCode: rawClean,
        normalizedAwb: awb,
        lookupCandidates: awbCandidates,
        status,
        scanSessionKey,
        userAgent,
      });
    }

    return NextResponse.json(response, { status: 200 });
  } catch (error: any) {
    console.error("[SCAN-AWB] Error:", error);
    if (rawCleanForLog) {
      void recordWarehouseScanMiss({
        rawCode: rawCleanForLog,
        status: "ERROR",
        errorMessage: error?.message || "Internal error",
        scanSessionKey: scanSessionKeyForLog,
        userAgent,
      });
    }
    return NextResponse.json(
      {
        ok: false,
        status: "ERROR",
        awb: "",
        match: null,
        error: { message: error.message || "Internal error" },
      },
      { status: 500 }
    );
  }
}

