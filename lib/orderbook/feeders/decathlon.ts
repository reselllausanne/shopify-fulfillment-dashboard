import { prisma } from "@/app/lib/prisma";
import { listSeenLeaving, listUnsettledUnits, type BookDb, type SeenLeaving } from "../book";
import { leavingOrder } from "../rules";
import { NO_SUPPLY, type UnitObservation } from "../types";
import { gtinOf, repeat, supplyFromLink, text, windowStart, type FeederResult } from "./common";

/** Decathlon's door (Mirakl): our copy of its orders and the parcels we recorded. Read-only. */

/** Accepted and paid, parcel expected from us. */
const TO_SHIP = new Set(["SHIPPING"]);
/** The marketplace says it left or arrived. */
const GONE = new Set(["SHIPPED", "TO_COLLECT", "RECEIVED", "DELIVERED", "CLOSED"]);
const DROPPED = new Set(["CANCELED", "CANCELLED", "ORDER_CANCELLED", "REFUSED", "REFUNDED"]);

export type DecathlonOrderNode = {
  id: string;
  orderId: string;
  orderNumber: string | null;
  orderDate: Date;
  orderState: string | null;
  recipientName: string | null;
  customerName: string | null;
  recipientCountryCode: string | null;
  customerCountryCode: string | null;
  lines: Array<{
    id: string;
    productTitle: string | null;
    size: string | null;
    gtin: string | null;
    supplierSku: string | null;
    offerSku: string | null;
    quantity: number | null;
    shipmentLines: Array<{ quantity: number | null; shipment: { shippedAt: Date | null; trackingNumber: string | null } | null }>;
    stockxMatch: {
      stockxOrderNumber: string | null;
      stockxStatus: string | null;
      matchType: string | null;
      stockxAwb: string | null;
      stockxEstimatedDelivery: Date | null;
      stockxLatestEstimatedDelivery: Date | null;
      stockxPurchaseDate?: Date | null;
      createdAt?: Date | null;
    } | null;
  }>;
};

/**
 * Pure: one order → one observation per unit. An order in a state we do not read (waiting for acceptance,
 * payment pending…) gives none: nothing to ship yet, nothing to close.
 */
export function decathlonUnits(order: DecathlonOrderNode, hasUnits: (lineRef: string) => boolean = () => false, seen: SeenLeaving = new Map()): UnitObservation[] {
  const state = String(order.orderState ?? "").toUpperCase();
  const toShip = TO_SHIP.has(state);
  const gone = GONE.has(state);
  const dropped = DROPPED.has(state);
  const out: UnitObservation[] = [];
  for (const line of order.lines) {
    const quantity = Number(line.quantity ?? 0);
    if (quantity <= 0) continue;
    // CLOSED without a parcel from us and without units of ours: not our business (refused, never accepted).
    if (!toShip && !dropped && !(gone && (state !== "CLOSED" || hasUnits(line.id) || line.shipmentLines.length))) continue;
    const sentLines = line.shipmentLines.filter((s) => s.shipment?.shippedAt);
    const shipped = Math.min(quantity, sentLines.reduce((n, s) => n + Number(s.quantity ?? 0), 0));
    const labelled = Math.min(quantity - shipped, line.shipmentLines.filter((s) => s.shipment && !s.shipment.shippedAt).reduce((n, s) => n + Number(s.quantity ?? 0), 0));
    const outTracking = sentLines.map((s) => text(s.shipment?.trackingNumber)).find(Boolean) ?? null;
    const leaving = leavingOrder(quantity, seen.get(line.id));
    const isShipped = new Set(leaving.slice(0, shipped));
    const isLabelled = new Set(leaving.slice(shipped, shipped + labelled));
    // The line's one purchase link belongs to the first unit not yet confirmed.
    const linked = Math.min(...leaving.slice(shipped));
    const m = line.stockxMatch;
    const link = m
      ? supplyFromLink({
          stockxStatus: m.stockxStatus,
          matchType: m.matchType,
          stockxOrderNumber: m.stockxOrderNumber,
          tracking: m.stockxAwb,
          eta: m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery,
          purchasedAt: m.stockxPurchaseDate ?? m.createdAt ?? null,
        })
      : NO_SUPPLY;
    const head = {
      channel: "DECATHLON" as const,
      orderRef: text(order.orderNumber) ?? order.orderId,
      orderKey: order.id,
      channelOrderId: text(order.orderNumber) && text(order.orderNumber) !== order.orderId ? order.orderId : null,
      lineRef: line.id,
      productName: line.productTitle ?? "Article",
      sizeLabel: text(line.size),
      gtin: gtinOf(line.gtin),
      sku: text(line.supplierSku) ?? text(line.offerSku),
      imageUrl: null,
      customerName: text(order.recipientName) ?? text(order.customerName),
      countryCode: text(order.recipientCountryCode) ?? text(order.customerCountryCode),
      express: false,
      orderedAt: order.orderDate,
    };
    out.push(
      ...repeat(quantity, (i): UnitObservation => {
        if (isShipped.has(i)) return { ...head, unitIndex: i, channelState: "CONFIRMED", channelNote: null, outTracking, supply: NO_SUPPLY };
        if (gone) return { ...head, unitIndex: i, channelState: "CONFIRMED", channelNote: `Commande ${state.toLowerCase()} côté Decathlon.`, outTracking, supply: NO_SUPPLY };
        if (dropped) return { ...head, unitIndex: i, channelState: "CANCELLED", channelNote: "Commande annulée.", outTracking: null, supply: NO_SUPPLY };
        if (isLabelled.has(i)) return { ...head, unitIndex: i, channelState: "LABELLED", channelNote: null, outTracking: null, supply: i === linked ? link : NO_SUPPLY };
        return { ...head, unitIndex: i, channelState: "OPEN", channelNote: null, outTracking: null, supply: i === linked ? link : NO_SUPPLY };
      })
    );
  }
  return out;
}

export async function feedDecathlon(db: BookDb, now: number = Date.now()): Promise<FeederResult> {
  const seen = await listSeenLeaving(db, ["DECATHLON"]);
  const unsettled = await listUnsettledUnits(db, "DECATHLON");
  const stillOpen = [...new Set(unsettled.map((u) => u.orderKey))];
  const lines = new Set(unsettled.map((u) => u.lineRef));
  const orders: DecathlonOrderNode[] = await prisma.decathlonOrder.findMany({
    where: { OR: [{ orderDate: { gte: windowStart(now) } }, ...(stillOpen.length ? [{ id: { in: stillOpen } }] : [])] },
    select: {
      id: true,
      orderId: true,
      orderNumber: true,
      orderDate: true,
      orderState: true,
      recipientName: true,
      customerName: true,
      recipientCountryCode: true,
      customerCountryCode: true,
      lines: {
        select: {
          id: true,
          productTitle: true,
          size: true,
          gtin: true,
          supplierSku: true,
          offerSku: true,
          quantity: true,
          shipmentLines: { select: { quantity: true, shipment: { select: { shippedAt: true, trackingNumber: true } } } },
          stockxMatch: {
            select: { stockxOrderNumber: true, stockxStatus: true, matchType: true, stockxAwb: true, stockxEstimatedDelivery: true, stockxLatestEstimatedDelivery: true, stockxPurchaseDate: true, createdAt: true },
          },
        },
      },
    },
  });
  return { observations: orders.flatMap((o) => decathlonUnits(o, (ref) => lines.has(ref), seen)), warnings: [] };
}
