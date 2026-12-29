import { isGalaxusLineExpress } from "@/galaxus/orders/expressDelivery";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders, type WarehouseLineShipmentCoverage } from "@/galaxus/warehouse/shipmentLineCoverage";
import { listSeenLeaving, listUnsettledUnits, type BookDb, type SeenLeaving } from "../book";
import { leavingOrder } from "../rules";
import { NO_SUPPLY, type Supply, type UnitObservation } from "../types";
import { gtinOf, otherSupplier, repeat, supplyFromLink, supplyFromOutside, text, windowStart, type FeederResult } from "./common";

/**
 * Galaxus' door: our copy of its orders (the EDI files are read elsewhere), the shipments we recorded and the
 * purchases made for each unit. Read-only.
 */

export type GalaxusMatch = {
  unitIndex: number;
  stockxOrderNumber: string | null;
  stockxStatus: string | null;
  matchType: string | null;
  stockxAwb: string | null;
  stockxEstimatedDelivery: Date | null;
  stockxLatestEstimatedDelivery: Date | null;
  /** When StockX took the order; a rebuy reuses the row, so createdAt is the first (cancelled) purchase. */
  stockxPurchaseDate?: Date | null;
  createdAt?: Date | null;
};

export type GalaxusOrderNode = {
  id: string;
  galaxusOrderId: string;
  orderNumber: string | null;
  orderDate: Date;
  deliveryType: string | null;
  expressDelivery: boolean | null;
  cancelledAt: Date | null;
  archivedAt: Date | null;
  /** We confirmed a cancellation to Galaxus (CANR uploaded): nothing more leaves for this order. */
  cancelConfirmedAt?: Date | null;
  /** Galaxus asked to cancel the order (CANP received): what is not bought yet is not to buy. */
  cancelRequestedAt?: Date | null;
  recipientName: string | null;
  customerName: string | null;
  recipientCountryCode: string | null;
  customerCountryCode: string | null;
  lines: Array<{
    id: string;
    productName: string;
    size: string | null;
    gtin: string | null;
    supplierSku: string | null;
    buyerPid: string | null;
    supplierPid: string | null;
    providerKey: string | null;
    supplierVariantId: string | null;
    quantity: number | null;
    warehouseMarkedShippedAt: Date | null;
    /** Arrival Galaxus promised the customer for this line (ORDP). */
    arrivalDateEnd?: Date | null;
    /** Galaxus no longer expects this position (closed on its side) although the order stays open. */
    closedAt?: Date | null;
    closedReason?: string | null;
    stockxMatches: GalaxusMatch[];
    externalBuys: Array<{ unitIndex: number; supplierKey?: string | null; supplierOrderNumber: string; trackingNumber: string | null; etaMax: Date | null; createdAt?: Date | null }>;
  }>;
};

/** A StockX purchase recorded for the order but linked to no line yet. */
export type SparePurchase = { galaxusOrderId: string; gtin: string | null; stockxOrderNumber: string | null; awb: string | null; etaMax: Date | null; createdAt?: Date | null };

const bare = (g: unknown) => String(g ?? "").replace(/^0+/, "");

/**
 * Pure: one order → one observation per unit of each line. What left is the units the desk sent (without that, the
 * first units of the line), then what is in a shipment being prepared, then what still waits.
 */
export function galaxusUnits(
  order: GalaxusOrderNode,
  coverage: Record<string, WarehouseLineShipmentCoverage>,
  spare: SparePurchase[],
  outTracking: string | null,
  /** Product photo by provider key (our Galaxus master data), when known. */
  images: Map<string, string> = new Map(),
  seen: SeenLeaving = new Map()
): UnitObservation[] {
  const direct = order.deliveryType !== "warehouse_delivery";
  const known = new Set(order.lines.flatMap((l) => l.stockxMatches.map((m) => m.stockxOrderNumber)));
  const pool = spare.filter((p) => p.galaxusOrderId === order.galaxusOrderId && !known.has(String(p.stockxOrderNumber)));
  const out: UnitObservation[] = [];
  for (const line of order.lines) {
    const quantity = Number(line.quantity ?? 0);
    if (quantity <= 0) continue;
    const c = coverage[line.id];
    const shipped = Math.min(quantity, Math.max(0, Number(c?.shipped ?? 0)));
    const reserved = Math.min(quantity - shipped, Math.max(0, Number(c?.reserved ?? 0)));
    const marked = Boolean(line.warehouseMarkedShippedAt) && reserved === 0;
    const leaving = leavingOrder(quantity, seen.get(line.id));
    const isShipped = new Set(leaving.slice(0, shipped));
    const isReserved = new Set(leaving.slice(shipped, shipped + reserved));
    const matches = new Map(line.stockxMatches.map((m) => [m.unitIndex, m]));
    const outside = new Map(line.externalBuys.map((b) => [b.unitIndex, b]));
    const supplier = otherSupplier(line);
    const head = {
      channel: direct ? ("GALAXUS_DIRECT" as const) : ("GALAXUS_WAREHOUSE" as const),
      orderRef: text(order.orderNumber) ?? order.galaxusOrderId,
      orderKey: order.id,
      // The supplier portal searches by this one; the customer and the EDI files use the order number.
      channelOrderId: text(order.orderNumber) && text(order.orderNumber) !== order.galaxusOrderId ? order.galaxusOrderId : null,
      lineRef: line.id,
      productName: line.productName,
      sizeLabel: text(line.size),
      gtin: gtinOf(line.gtin),
      sku: text(line.supplierSku),
      imageUrl: images.get(String(line.supplierSku ?? "")) ?? null,
      customerName: text(order.recipientName) ?? text(order.customerName),
      countryCode: text(order.recipientCountryCode) ?? text(order.customerCountryCode),
      express: isGalaxusLineExpress(order.expressDelivery, order.orderDate, line.arrivalDateEnd),
      orderedAt: order.orderDate,
    };
    const supplyOf = (i: number): Supply => {
      const m = matches.get(i);
      if (m) {
        return supplyFromLink({
          stockxStatus: m.stockxStatus,
          matchType: m.matchType,
          stockxOrderNumber: m.stockxOrderNumber,
          tracking: m.stockxAwb,
          eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
          purchasedAt: m.stockxPurchaseDate ?? m.createdAt ?? null,
        });
      }
      const b = outside.get(i);
      if (b) return supplyFromOutside({ supplierName: supplier ?? b.supplierKey ?? null, supplierOrderNumber: b.supplierOrderNumber, trackingNumber: b.trackingNumber, etaMax: b.etaMax, createdAt: b.createdAt ?? null });
      const at = pool.findIndex((p) => bare(p.gtin) === bare(line.gtin));
      if (at >= 0) {
        const [p] = pool.splice(at, 1);
        const tracking = text(p.awb);
        return { stage: tracking ? "IN_TRANSIT" : "BOUGHT", supplierName: "STOCKX", supplierRef: text(p.stockxOrderNumber), tracking, eta: p.etaMax, purchasedAt: p.createdAt ?? null };
      }
      return supplier ? { ...NO_SUPPLY, stage: "OTHER_SUPPLIER", supplierName: supplier } : NO_SUPPLY;
    };
    out.push(
      ...repeat(quantity, (i): UnitObservation => {
        if (isShipped.has(i)) return { ...head, unitIndex: i, channelState: "CONFIRMED", channelNote: null, outTracking, supply: NO_SUPPLY };
        if (marked) return { ...head, unitIndex: i, channelState: "CONFIRMED", channelNote: "Ligne marquée expédiée.", outTracking, supply: NO_SUPPLY };
        if (order.cancelledAt) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Commande annulée.", outTracking: null, supply: NO_SUPPLY };
        if (line.closedAt) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: `Position fermée côté Galaxus.${line.closedReason ? ` ${line.closedReason}` : ""}`, outTracking: null, supply: NO_SUPPLY };
        if (order.cancelConfirmedAt) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Annulation confirmée à Galaxus (CANR).", outTracking: null, supply: NO_SUPPLY };
        if (isReserved.has(i)) return { ...head, unitIndex: i, channelState: "LABELLED", channelNote: null, outTracking: null, supply: supplyOf(i) };
        if (order.archivedAt) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Commande archivée sans expédition.", outTracking: null, supply: NO_SUPPLY };
        const supply = supplyOf(i);
        // A pair already bought for it is a person's decision (refuse the cancellation, or keep the pair for the stock).
        if (order.cancelRequestedAt && (supply.stage === "NONE" || supply.stage === "CANCELLED")) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Annulation demandée par Galaxus (CANP).", outTracking: null, supply: NO_SUPPLY };
        return { ...head, unitIndex: i, channelState: "OPEN", channelNote: null, outTracking: null, supply };
      })
    );
  }
  return out;
}

const ORDER_SELECT = {
  id: true,
  galaxusOrderId: true,
  orderNumber: true,
  orderDate: true,
  deliveryType: true,
  expressDelivery: true,
  cancelledAt: true,
  archivedAt: true,
  recipientName: true,
  customerName: true,
  recipientCountryCode: true,
  customerCountryCode: true,
  lines: {
    select: {
      id: true,
      productName: true,
      size: true,
      gtin: true,
      supplierSku: true,
      buyerPid: true,
      supplierPid: true,
      providerKey: true,
      supplierVariantId: true,
      quantity: true,
      warehouseMarkedShippedAt: true,
      arrivalDateEnd: true,
      closedAt: true,
      closedReason: true,
      stockxMatches: {
        select: { unitIndex: true, stockxOrderNumber: true, stockxStatus: true, matchType: true, stockxAwb: true, stockxEstimatedDelivery: true, stockxLatestEstimatedDelivery: true, stockxPurchaseDate: true, createdAt: true },
      },
      externalBuys: { where: { cancelledAt: null }, select: { unitIndex: true, supplierKey: true, supplierOrderNumber: true, trackingNumber: true, etaMax: true, createdAt: true } },
    },
  },
} as const;

export async function feedGalaxus(db: BookDb, now: number = Date.now()): Promise<FeederResult> {
  const seen = await listSeenLeaving(db, ["GALAXUS_DIRECT", "GALAXUS_WAREHOUSE"]);
  const unsettled = await Promise.all([listUnsettledUnits(db, "GALAXUS_DIRECT"), listUnsettledUnits(db, "GALAXUS_WAREHOUSE")]);
  const stillOpen = [...new Set(unsettled.flat().map((u) => u.orderKey))];
  const orders: GalaxusOrderNode[] = await prisma.galaxusOrder.findMany({
    where: { OR: [{ orderDate: { gte: windowStart(now) }, deliveryType: { in: ["direct_delivery", "warehouse_delivery"] } }, ...(stillOpen.length ? [{ id: { in: stillOpen } }] : [])] },
    select: ORDER_SELECT,
  });
  if (!orders.length) return { observations: [], warnings: [] };
  const ids = orders.map((o) => o.id);
  const refs = orders.map((o) => o.galaxusOrderId);
  // Only orders still alive can be changed by a cancellation message.
  const cancels = await loadCancellations(orders.filter((o) => !o.cancelledAt && !o.archivedAt).map((o) => o.id));
  for (const o of orders) {
    o.cancelConfirmedAt = cancels.confirmed.get(o.id) ?? null;
    o.cancelRequestedAt = cancels.requested.get(o.id) ?? null;
  }
  const [delr, items, purchases, parcels] = await Promise.all([
    loadDelrShipmentIdsForOrders(ids, refs),
    loadShipmentItemsForOrders(ids),
    prisma.stxPurchaseUnit.findMany({
      where: { galaxusOrderId: { in: refs }, cancelledAt: null, stockxOrderNumber: { not: null } },
      select: { galaxusOrderId: true, gtin: true, stockxOrderNumber: true, awb: true, etaMax: true, createdAt: true },
    }),
    prisma.shipmentItem.findMany({
      where: { orderId: { in: ids }, shipment: { trackingNumber: { not: null } } },
      select: { orderId: true, shipment: { select: { trackingNumber: true, delrSentAt: true, createdAt: true } } },
      orderBy: { shipment: { createdAt: "asc" } },
    }),
  ]);
  const coverage = computeShipmentCoverageForOrders(orders, items, delr);
  const outTracking = new Map<string, string>();
  for (const p of parcels) {
    if (p.orderId && p.shipment.delrSentAt && !outTracking.has(p.orderId)) outTracking.set(p.orderId, String(p.shipment.trackingNumber));
  }
  const images = await productImages(orders.flatMap((o) => o.lines.map((l) => String(l.supplierSku ?? ""))).filter(Boolean));
  const observations = orders.flatMap((o) => galaxusUnits(o, coverage, purchases, outTracking.get(o.id) ?? null, images, seen));
  return { observations, warnings: [] };
}

/**
 * What the EDI files say about cancellations: a request Galaxus sent us (CANP, kept as a status event) and a
 * confirmation we sent back (CANR uploaded). Neither sets `cancelledAt` on the order by itself.
 */
async function loadCancellations(orderIds: string[]): Promise<{ confirmed: Map<string, Date>; requested: Map<string, Date> }> {
  const confirmed = new Map<string, Date>();
  const requested = new Map<string, Date>();
  if (!orderIds.length) return { confirmed, requested };
  try {
    const wanted = new Set(orderIds);
    // The CANR files are a handful (read by their own index); the events are asked for by order.
    const files = await prisma.galaxusEdiFile.findMany({ where: { direction: "OUT", docType: "CANR", status: "uploaded", orderId: { not: null } }, select: { orderId: true, createdAt: true, payloadJson: true } });
    for (const f of files) {
      // Since 2026-12-15 a CANR answers item by item: one that refused everything (pair already bought) confirms nothing.
      const anyAccepted = (f.payloadJson as { anyAccepted?: boolean } | null)?.anyAccepted;
      if (anyAccepted === false) continue;
      if (f.orderId && wanted.has(f.orderId) && !confirmed.has(f.orderId)) confirmed.set(f.orderId, f.createdAt);
    }
    for (let i = 0; i < orderIds.length; i += 1000) {
      const events = await prisma.orderStatusEvent.findMany({ where: { orderId: { in: orderIds.slice(i, i + 1000) }, type: "CANCEL_REQUEST" }, select: { orderId: true, createdAt: true } });
      for (const e of events) if (!requested.has(e.orderId)) requested.set(e.orderId, e.createdAt);
    }
  } catch (err) {
    // Without these two readings the units simply stay as the order says.
    console.warn(`[orderbook] galaxus cancellations: ${(err as Error)?.message ?? err}`);
  }
  return { confirmed, requested };
}

/** The main photo of each provider key from the Galaxus master data we send; empty when that table is absent. */
async function productImages(keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(keys)];
  if (!unique.length) return out;
  try {
    const rows = await prisma.$queryRaw<Array<{ providerKey: string; img: string | null }>>(
      Prisma.sql`SELECT "providerKey", "rowJson"->>'MainImageUrl' AS img FROM "GalaxusFeedMasterSnapshot" WHERE "providerKey" IN (${Prisma.join(unique)})`
    );
    for (const r of rows) if (r.img) out.set(r.providerKey, r.img);
  } catch {
    // No master data here (test database, other deployment): rows simply show no photo.
  }
  return out;
}
