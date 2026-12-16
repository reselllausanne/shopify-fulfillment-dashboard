import type { PrismaClient } from "@prisma/client";
import { isSwissPostOutbound, shopifyOrderIdAliases, toShopifyOrderGid } from "@/app/lib/swissPostCustomerTracking";
import { savOrderName } from "@/lib/sav/tasks";
import { swissPostMailpieceIds } from "@/lib/swissPostTracking";
import { compactTracking, isFinalStatus, isTerminalStatus, swissPostTrackingLink } from "./stuck";

/**
 * The parcels we sent with Swiss Post and that may still be on their way: Shopify parcels made at the scan
 * station, Galaxus shipments (direct to the customer, or to the Galaxus warehouse), Decathlon shipments.
 * Read-only. A customer tracking is only ever a Swiss Post number: anything else (a StockX inbound AWB written
 * by mistake, a foreign carrier) is left out.
 */

export type ParcelChannel = "SHOPIFY" | "GALAXUS_DIRECT" | "GALAXUS_WAREHOUSE" | "DECATHLON";

export const SWISS_POST = "Poste suisse";

export type WatchedParcel = {
  /** The parcel number without dots or spaces: one parcel, one key. */
  key: string;
  channel: ParcelChannel;
  /** The order as the SAV screens write it ("#8101" for Shopify, the portal number elsewhere). */
  orderName: string;
  orderRef: string;
  /** Galaxus: the number the partner portal searches by. */
  portalRef?: string;
  trackingNumber: string;
  trackingUrl: string;
  carrier: string;
  /** When the parcel left (label made at the scan station, shipment marked sent). */
  shippedAt: Date;
  /** The parcel numbers Swiss Post may know the parcel by (mailpiece IDs, without dots), best first. */
  mailpieceIds: string[];
  /** Shopify: the fulfillment records of the parcel, where its final Swiss Post status is kept (swissPostStatus). */
  recordIds?: string[];
};

const clean = (v: string | null | undefined) => {
  const s = String(v ?? "").trim();
  return s || null;
};

export type ShopifyRecordRow = {
  id: string;
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  trackingNumber: string;
  trackingUrl: string | null;
  trackingCompany: string | null;
  swissPostLabelId: string | null;
  swissPostBarcode: string | null;
  swissPostStatus: string | null;
  labelGeneratedAt: Date | null;
  createdAt: Date;
};

export type ShopifyOrderFacts = { cancelledAt: Date | null; financialStatus: string | null; orderName?: string | null };

/**
 * Pure: a Shopify parcel worth watching, or null (cancelled or refunded order, not Swiss Post, or a status after which
 * it is not lost: delivered or returned, kept on the record by the watch, or waiting at a post office).
 */
export function parcelFromShopifyRecord(r: ShopifyRecordRow, order: ShopifyOrderFacts | null | undefined, opts?: { keepUntilFinal?: boolean }): WatchedParcel | null {
  if (order?.cancelledAt || /^refunded$/i.test(String(order?.financialStatus ?? "").trim())) return null;
  // keepUntilFinal: a parcel waiting at a post office is still followed (it may come back to us).
  if (opts?.keepUntilFinal ? isFinalStatus(r.swissPostStatus) : isTerminalStatus(r.swissPostStatus)) return null;
  const number = clean(r.trackingNumber) ?? clean(r.swissPostLabelId) ?? clean(r.swissPostBarcode);
  if (!number || !isSwissPostOutbound({ trackingNumber: number, trackingUrl: r.trackingUrl, trackingCompany: r.trackingCompany })) return null;
  const orderRef = clean(r.shopifyOrderName) ?? clean(order?.orderName) ?? r.shopifyOrderId;
  return {
    key: compactTracking(number),
    channel: "SHOPIFY",
    orderName: savOrderName("SHOPIFY", orderRef) ?? orderRef,
    orderRef,
    trackingNumber: number,
    trackingUrl: swissPostTrackingLink(number),
    carrier: SWISS_POST,
    shippedAt: r.labelGeneratedAt ?? r.createdAt,
    mailpieceIds: swissPostMailpieceIds([r.swissPostLabelId, r.trackingNumber, r.swissPostBarcode]),
    recordIds: [r.id],
  };
}

export type GalaxusShipmentRow = {
  trackingNumber: string | null;
  carrierFinal: string | null;
  carrierRaw: string | null;
  shippedAt: Date | null;
  order: { galaxusOrderId: string; orderNumber: string | null; cancelledAt: Date | null; deliveryType: string | null } | null;
};

/** Pure: a Galaxus shipment that left with a Swiss Post number, or null. */
export function parcelFromGalaxusShipment(s: GalaxusShipmentRow): WatchedParcel | null {
  const number = clean(s.trackingNumber);
  if (!number || !s.shippedAt || !s.order || s.order.cancelledAt) return null;
  if (!isSwissPostOutbound({ trackingNumber: number, trackingCompany: s.carrierFinal ?? s.carrierRaw })) return null;
  const orderRef = clean(s.order.orderNumber) ?? s.order.galaxusOrderId;
  const channel: ParcelChannel = s.order.deliveryType === "warehouse_delivery" ? "GALAXUS_WAREHOUSE" : "GALAXUS_DIRECT";
  return {
    key: compactTracking(number),
    channel,
    orderName: savOrderName(channel, orderRef) ?? orderRef,
    portalRef: s.order.galaxusOrderId,
    orderRef,
    trackingNumber: number,
    trackingUrl: swissPostTrackingLink(number),
    carrier: SWISS_POST,
    shippedAt: s.shippedAt,
    mailpieceIds: swissPostMailpieceIds([number]),
  };
}

/** Decathlon (Mirakl) states after which a parcel is no longer ours to chase: received, closed, cancelled. */
const DECATHLON_DONE = new Set(["RECEIVED", "CLOSED", "CANCELED", "CANCELLED", "ORDER_CANCELLED", "REFUSED", "REFUNDED"]);

export type DecathlonShipmentRow = {
  trackingNumber: string | null;
  carrierFinal: string | null;
  carrierRaw: string | null;
  shippedAt: Date | null;
  order: { orderId: string; orderNumber: string | null; orderState: string | null } | null;
};

/** Pure: a Decathlon shipment that left with a Swiss Post number, or null. */
export function parcelFromDecathlonShipment(s: DecathlonShipmentRow): WatchedParcel | null {
  const number = clean(s.trackingNumber);
  if (!number || !s.shippedAt || !s.order) return null;
  if (DECATHLON_DONE.has(String(s.order.orderState ?? "").toUpperCase())) return null;
  if (!isSwissPostOutbound({ trackingNumber: number, trackingCompany: s.carrierFinal ?? s.carrierRaw })) return null;
  const orderRef = clean(s.order.orderNumber) ?? s.order.orderId;
  return {
    key: compactTracking(number),
    channel: "DECATHLON",
    orderName: savOrderName("DECATHLON", orderRef) ?? orderRef,
    orderRef,
    trackingNumber: number,
    trackingUrl: swissPostTrackingLink(number),
    carrier: SWISS_POST,
    shippedAt: s.shippedAt,
    mailpieceIds: swissPostMailpieceIds([number]),
  };
}

/**
 * Pure: one row per parcel (the first source that names it wins), the most recent departures first. The Shopify
 * records of one parcel (one parcel for two orders) all stay on it: each keeps the final status.
 */
export function mergeParcels(...lists: Array<Array<WatchedParcel | null>>): WatchedParcel[] {
  const seen = new Map<string, WatchedParcel>();
  for (const list of lists) {
    for (const p of list) {
      if (!p || !p.key) continue;
      const first = seen.get(p.key);
      if (!first) seen.set(p.key, p);
      else if (p.recordIds?.length) seen.set(p.key, { ...first, recordIds: [...new Set([...(first.recordIds ?? []), ...p.recordIds])] });
    }
  }
  return [...seen.values()].sort((a, b) => b.shippedAt.getTime() - a.shippedAt.getTime());
}

export type ParcelDb = Pick<PrismaClient, "shopifyFulfillmentRecord" | "shopifyOrder" | "shipment" | "decathlonShipment">;

/** Rows read per source at most; at ~40 orders a day, three weeks fit well under it. */
const PER_SOURCE = 2000;

/**
 * The parcels sent in the last `windowDays` days. Each source is read on its own: one table missing on this
 * database names itself in `warnings` and the others still count.
 */
export async function listWatchedParcels(db: ParcelDb, opts: { now: Date; windowDays: number; keepUntilFinal?: boolean }): Promise<{ parcels: WatchedParcel[]; warnings: string[] }> {
  const since = new Date(opts.now.getTime() - opts.windowDays * 86_400_000);
  const warnings: string[] = [];
  const soft = async (label: string, run: () => Promise<Array<WatchedParcel | null>>) => {
    try {
      return await run();
    } catch (err) {
      warnings.push(`${label} : ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      return [];
    }
  };

  // A Shopify parcel with La Poste is a label made here (fulfill-from-awb sets labelGeneratedAt, indexed): a record
  // without one carries a StockX AWB or a barcode, never a customer parcel.
  const shopify = await soft("Colis Shopify", async () => {
    const rows = await db.shopifyFulfillmentRecord.findMany({
      where: { labelGeneratedAt: { gte: since } },
      orderBy: { labelGeneratedAt: "desc" },
      take: PER_SOURCE,
      select: {
        id: true,
        shopifyOrderId: true,
        shopifyOrderName: true,
        trackingNumber: true,
        trackingUrl: true,
        trackingCompany: true,
        swissPostLabelId: true,
        swissPostBarcode: true,
        swissPostStatus: true,
        labelGeneratedAt: true,
        createdAt: true,
      },
    });
    const ids = [...new Set(rows.flatMap((r) => shopifyOrderIdAliases(r.shopifyOrderId)))];
    const orders = ids.length
      ? await db.shopifyOrder.findMany({ where: { shopifyOrderId: { in: ids } }, select: { shopifyOrderId: true, orderName: true, cancelledAt: true, financialStatus: true } })
      : [];
    const byGid = new Map(orders.map((o) => [toShopifyOrderGid(o.shopifyOrderId), o]));
    return rows.map((r) => parcelFromShopifyRecord(r, byGid.get(toShopifyOrderGid(r.shopifyOrderId)), { keepUntilFinal: opts.keepUntilFinal }));
  });

  const galaxus = await soft("Colis Galaxus", async () => {
    const rows = await db.shipment.findMany({
      where: { trackingNumber: { not: null }, shippedAt: { gte: since } },
      orderBy: { shippedAt: "desc" },
      take: PER_SOURCE,
      select: {
        trackingNumber: true,
        carrierFinal: true,
        carrierRaw: true,
        shippedAt: true,
        order: { select: { galaxusOrderId: true, orderNumber: true, cancelledAt: true, deliveryType: true } },
      },
    });
    return rows.map(parcelFromGalaxusShipment);
  });

  const decathlon = await soft("Colis Decathlon", async () => {
    const rows = await db.decathlonShipment.findMany({
      where: { trackingNumber: { not: null }, shippedAt: { gte: since } },
      orderBy: { shippedAt: "desc" },
      take: PER_SOURCE,
      select: {
        trackingNumber: true,
        carrierFinal: true,
        carrierRaw: true,
        shippedAt: true,
        order: { select: { orderId: true, orderNumber: true, orderState: true } },
      },
    });
    return rows.map(parcelFromDecathlonShipment);
  });

  return { parcels: mergeParcels(shopify, galaxus, decathlon), warnings };
}

/**
 * Swiss Post says the parcel is delivered or returned: its Shopify fulfillment records keep that status (the column
 * the tracking route writes too), and the watch leaves them out from then on (parcelFromShopifyRecord). Our own
 * table only: nothing is written to Shopify. False when no record took it.
 */
export async function saveShopifyFinalStatus(db: Pick<PrismaClient, "shopifyFulfillmentRecord">, recordIds: string[], status: string): Promise<boolean> {
  const ids = [...new Set(recordIds.filter(Boolean))];
  const value = String(status ?? "").trim().toUpperCase();
  if (ids.length === 0 || !value) return false;
  const done = await db.shopifyFulfillmentRecord.updateMany({ where: { id: { in: ids } }, data: { swissPostStatus: value } });
  return done.count > 0;
}
