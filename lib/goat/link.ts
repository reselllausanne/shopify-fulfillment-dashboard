/**
 * A GOAT purchase, written where a StockX one is: the channel's own record of it. Everything that follows a StockX purchase
 * reads that record: the parcel scan at the desk, the cost of the order, the customer's mails and tracking page (shop), the
 * order book. Galaxus: `GalaxusExternalBuy` (supplier GOAT). Shop: `OrderMatch`, number « GOAT-<n> ».
 * Written at the purchase by the buyer, and again at each reading of GOAT's history (follow.ts), which also brings in the
 * purchases typed by hand in « Saisir l'achat ».
 */
import { prisma } from "@/app/lib/prisma";
import type { StockXState } from "@/app/lib/stockxTracking";
import { getStepTitles } from "@/app/lib/stockxStatus";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import { goatEta, goatNumber, type GoatWordKind } from "@/lib/orderbook/goatSync";

export type GoatUnit = { channel: string; orderRef: string; orderKey: string; lineRef: string; unitIndex: number; productName: string; sku: string | null; sizeLabel: string | null; purchasedAt: Date | null };
export type GoatPurchase = { number: string; word: GoatWordKind | null; tracking?: string | null; trackingUrl?: string | null; chf?: number | null };

/** A purchase noted long after the click does not tell the customer « just bought ». */
const FRESH_MS = 48 * 3_600_000;
/** GOAT's word in the vocabulary the StockX records use. */
const STATUS: Record<GoatWordKind, string> = { CANCELLED: "CANCELLED", DELIVERED: "DELIVERED", SHIPPED: "SHIPPED" };

/** Pure: the steps of a purchase GOAT has checked and sent to us, as the customer's mail and tracking page read them. */
export function shippedStates(): StockXState[] {
  return getStepTitles("STANDARD").map((title, i) => (i < 4 ? { title, status: "SUCCESS", progress: "COMPLETED" } : { title, status: "UPCOMING", progress: "UPCOMING" }) as StockXState);
}

async function linkGalaxus(u: GoatUnit, p: GoatPurchase): Promise<string> {
  const where = { galaxusOrderLineId_unitIndex: { galaxusOrderLineId: u.lineRef, unitIndex: u.unitIndex } };
  const row = await prisma.galaxusExternalBuy.findUnique({ where });
  const same = row && goatNumber(row.supplierOrderNumber) === goatNumber(p.number);
  if (row && !same && !row.cancelledAt) return "un autre achat est noté sur la ligne";
  if (p.word === "CANCELLED") {
    if (!same || row.cancelledAt) return "rien à annuler";
    await prisma.galaxusExternalBuy.update({ where, data: { status: STATUS.CANCELLED, cancelledAt: new Date(), cancelledReason: "Annulée ou remboursée par GOAT." } });
    return "annulée";
  }
  const facts = { status: p.word ? STATUS[p.word] : "ORDERED", ...(p.tracking ? { trackingNumber: p.tracking, trackingUrl: p.trackingUrl ?? null } : {}), ...(p.chf ? { costAmount: Math.round(p.chf * 100) / 100 } : {}), ...(u.purchasedAt ? { etaMax: goatEta(u.purchasedAt) } : {}) };
  if (same) {
    if (row.cancelledAt) return "déjà annulée";
    await prisma.galaxusExternalBuy.update({ where, data: { ...facts, ...(row.costAmount ? { costAmount: row.costAmount } : {}) } });
    return "à jour";
  }
  const line = await prisma.galaxusOrderLine.findUnique({ where: { id: u.lineRef }, select: { orderId: true } });
  if (!line) return "ligne introuvable";
  const fresh = { galaxusOrderId: line.orderId, supplierKey: "GOAT", supplierOrderNumber: goatNumber(p.number), currencyCode: "CHF", costAmount: null, trackingNumber: null, trackingUrl: null, etaMin: null, note: null, cancelledAt: null, cancelledReason: null, ...facts };
  await prisma.galaxusExternalBuy.upsert({ where, create: { ...fresh, galaxusOrderLineId: u.lineRef, unitIndex: u.unitIndex }, update: { ...fresh, createdAt: new Date() } });
  return "créée";
}

async function linkShop(u: GoatUnit, p: GoatPurchase): Promise<string> {
  const number = `GOAT-${goatNumber(p.number)}`;
  const row = await prisma.orderMatch.findUnique({ where: { shopifyLineItemId: u.lineRef }, select: { id: true, stockxOrderNumber: true, stockxStatus: true, stockxAwb: true } });
  const same = row && goatNumber(row.stockxOrderNumber) === goatNumber(p.number);
  if (row && !same && linkedBuyBlocksNewPurchase(row)) return "un autre achat est noté sur la ligne";
  if (p.word === "CANCELLED") {
    if (!same || !linkedBuyBlocksNewPurchase(row)) return "rien à annuler";
    await prisma.orderMatch.update({ where: { id: row.id }, data: { stockxStatus: STATUS.CANCELLED } });
    return "annulée";
  }
  if (!same) {
    const [{ loadShopifyLine }, { linkStockxBuyToShopify }] = await Promise.all([import("@/lib/stockxCheckout"), import("@/lib/stockxAutoCheckout/linkAfterBuy")]);
    const line = await loadShopifyLine(u.orderRef, u.lineRef, { strictLine: true });
    const r = await linkStockxBuyToShopify({
      shopifyOrderId: line.shopifyOrderId || u.orderKey,
      shopifyOrderName: u.orderRef,
      shopifyLineItemId: u.lineRef,
      shopifyCreatedAt: line.createdAt,
      shopifyProductTitle: u.productName,
      shopifySku: u.sku,
      shopifySizeEU: u.sizeLabel,
      shopifyTotalPrice: Number(line.saleChf) || 0,
      shopifyCustomerEmail: line.customerEmail,
      shopifyCustomerFirstName: line.customerFirstName,
      shopifyCustomerLastName: line.customerLastName,
      shopifyLineItemImageUrl: line.lineItemImageUrl,
      stockxOrderNumber: number,
      supplierCost: p.chf ?? 0,
      desiredLane: "STANDARD",
      estimatedDelivery: u.purchasedAt ? goatEta(u.purchasedAt) : null,
      skipPostLinkEmail: !u.purchasedAt || Date.now() - u.purchasedAt.getTime() > FRESH_MS,
    });
    if (!r.ok) throw new Error(r.error ?? "fiche d'achat refusée");
  }
  const id = same ? row.id : (await prisma.orderMatch.findUniqueOrThrow({ where: { shopifyLineItemId: u.lineRef }, select: { id: true } })).id;
  if (!p.word) return same ? "à jour" : "créée";
  const news = !same || !row.stockxAwb;
  await prisma.orderMatch.update({ where: { id }, data: { stockxStatus: STATUS[p.word], ...(p.tracking ? { stockxAwb: p.tracking, stockxTrackingUrl: p.trackingUrl ?? null } : {}), ...(p.word === "SHIPPED" ? { stockxStates: shippedStates() as object[] } : {}) } });
  // « Checked and on its way to Switzerland »: the same mail as a StockX parcel, once (the event table remembers).
  if (p.word === "SHIPPED" && news) {
    const { sendMilestoneEmailForMatch } = await import("@/app/lib/notifications/stockxEmail");
    const mail = await sendMilestoneEmailForMatch({ matchId: id });
    if (!mail.ok) console.warn("[goat] customer mail not sent", u.orderRef, mail.error);
  }
  return same ? "à jour" : "créée";
}

/** The channel's record of this purchase, created or brought up to date. Says what it did. */
export async function linkGoatPurchase(u: GoatUnit, p: GoatPurchase): Promise<string> {
  if (/^GALAXUS_/.test(u.channel)) return linkGalaxus(u, p);
  if (u.channel === "SHOPIFY") return linkShop(u, p);
  return "canal sans fiche d'achat";
}
