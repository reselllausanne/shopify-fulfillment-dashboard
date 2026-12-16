import type { PrismaClient } from "@prisma/client";
import { platformOf, UNDELIVERABLE_KIND, UNDELIVERABLE_REASON_LABEL, undeliverableReturnId } from "./rules";

/**
 * The return file of a parcel coming back undelivered: a MarketplaceReturn the warehouse scan finds by the
 * parcel number (returnLabelNumber), listed with the awaited return parcels. No marketplace return exists
 * behind it (externalReturnId "undeliverable:<parcel>"): the refund, if any, goes through the SAV order sheet,
 * never through a Shopify return.
 */

export type UndeliverableParcel = {
  key: string;
  channel: string;
  orderName: string;
  orderRef: string;
  portalRef: string | null;
  trackingNumber: string;
  trackingUrl: string;
  shippedAt: Date;
  returnedAt: Date;
  statusTitle: string | null;
};

export type ReturnLine = { title: string; variantTitle: string | null; sku: string | null; gtin: string | null; quantity: number };

type LinesDb = Pick<PrismaClient, "orderMatch" | "galaxusOrder" | "decathlonOrder">;

/** Best effort: what was in the parcel, from our own tables (the pop-up shows it; nothing fails without it). */
export async function describeOrderLines(db: LinesDb, p: Pick<UndeliverableParcel, "channel" | "orderRef" | "orderName" | "portalRef">): Promise<ReturnLine[]> {
  try {
    const platform = platformOf(p.channel);
    if (platform === "shopify") {
      const rows = await db.orderMatch.findMany({
        where: { shopifyOrderName: { in: [...new Set([p.orderName, p.orderRef, p.orderRef.replace(/^#/, ""), `#${p.orderRef.replace(/^#/, "")}`])] } },
        select: { shopifyProductTitle: true, shopifySku: true, shopifySizeEU: true },
        take: 20,
      });
      return rows.map((r) => ({ title: r.shopifyProductTitle, variantTitle: r.shopifySizeEU ? `EU ${r.shopifySizeEU}` : null, sku: r.shopifySku, gtin: null, quantity: 1 }));
    }
    if (platform === "galaxus") {
      const order = await db.galaxusOrder.findFirst({
        where: { OR: [...(p.portalRef ? [{ galaxusOrderId: p.portalRef }] : []), { orderNumber: p.orderRef }, { galaxusOrderId: p.orderRef }] },
        select: { lines: { select: { productName: true, size: true, gtin: true, supplierSku: true, quantity: true } } },
      });
      return (order?.lines ?? []).map((l) => ({ title: l.productName, variantTitle: l.size, sku: l.supplierSku, gtin: l.gtin, quantity: l.quantity }));
    }
    const order = await db.decathlonOrder.findFirst({
      where: { OR: [{ orderNumber: p.orderRef }, { orderId: p.orderRef }] },
      select: { lines: { select: { productTitle: true, size: true, gtin: true, quantity: true } } },
    });
    return (order?.lines ?? []).map((l) => ({ title: l.productTitle ?? "Article", variantTitle: l.size, sku: null, gtin: l.gtin, quantity: l.quantity }));
  } catch {
    return [];
  }
}

type ReturnDb = Pick<PrismaClient, "marketplaceReturn"> & LinesDb;

/**
 * Opens the return file once (same parcel again: the existing file, untouched: the warehouse may already have
 * scanned it). Returns the file id and whether this call created it.
 */
export async function upsertUndeliverableReturn(db: ReturnDb, p: UndeliverableParcel): Promise<{ id: string; created: boolean }> {
  const platform = platformOf(p.channel);
  const externalReturnId = undeliverableReturnId(p.key);
  const existing = await db.marketplaceReturn.findUnique({ where: { platform_externalReturnId: { platform, externalReturnId } }, select: { id: true } });
  if (existing) return { id: existing.id, created: false };
  const lines = await describeOrderLines(db, p);
  const at = new Date().toISOString();
  const row = await db.marketplaceReturn.create({
    data: {
      platform,
      externalReturnId,
      externalOrderId: platform === "shopify" ? p.orderName : p.orderRef,
      productTitle: lines[0]?.title ?? null,
      sku: lines[0]?.sku ?? null,
      quantity: Math.max(1, lines.reduce((n, l) => n + l.quantity, 0)),
      returnLabelNumber: p.trackingNumber,
      returnAmount: 0,
      currency: "CHF",
      returnReasonCode: UNDELIVERABLE_KIND,
      returnReasonLabel: UNDELIVERABLE_REASON_LABEL,
      localStatus: "pending_receipt",
      processStep: "pending",
      syncedAt: new Date(),
      apiSource: "swiss-post-tracking",
      rawJson: {
        kind: UNDELIVERABLE_KIND,
        channel: p.channel,
        order: { name: p.orderName, ref: p.orderRef, portalRef: p.portalRef },
        parcel: { key: p.key, trackingNumber: p.trackingNumber, trackingUrl: p.trackingUrl, shippedAt: p.shippedAt.toISOString(), returnedAt: p.returnedAt.toISOString(), statusTitle: p.statusTitle },
        lineItems: lines.map((l) => ({ title: l.title, variantTitle: l.variantTitle, sku: l.sku, gtin: l.gtin, quantity: l.quantity, unitAmount: null })),
        reverseDelivery: { trackingNumber: p.trackingNumber, trackingUrl: p.trackingUrl },
      },
      auditLogJson: [{ at, step: "undeliverable_detected", ok: true, source: "swiss-post-tracking", status: p.statusTitle }],
    },
    select: { id: true },
  });
  return { id: row.id, created: true };
}
