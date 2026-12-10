/**
 * Guards for the MANUAL link routes (dashboard save-match, Galaxus manual entry / match): the same rules as the
 * automatic link (linkAfterBuy / linkAfterBuyGalaxus), so a person correcting a link cannot create what the
 * buyer would refuse.
 *  - one StockX order backs ONE sale: another line of the channel, or another channel, already holds it -> refuse;
 *  - another number replacing the stored one is a NEW purchase: the old parcel data (awb, chain, states, ETA,
 *    status) must not follow it, and on Galaxus the old purchase's unit is closed.
 * A person may still replace a live buy on purpose (it becomes an extra pair); the buyer never may.
 */
import { prisma } from "@/app/lib/prisma";
import { buildStockxOrderClaimIndex, findStockxOrderClaim } from "@/app/lib/stockxCrossChannelClaims";
import { aliveUnitsOfBuysWhere } from "@/lib/stockxBuyer/terminalUnits";

/** A real StockX buy number (01- / 03-...). Manual / local / external references are never claimed. */
export function isRealStockxNumber(n: string | null | undefined): boolean {
  return /^0\d/.test(String(n ?? "").trim());
}

/** Pure: does `next` replace a DIFFERENT stored number (a new purchase)? */
export function isReplacementBuy(prev: string | null | undefined, next: string | null | undefined): boolean {
  const p = String(prev ?? "").trim().toUpperCase();
  const n = String(next ?? "").trim().toUpperCase();
  return Boolean(p) && Boolean(n) && p !== n;
}

export type ManualLinkRefusal = { code: "claimed_elsewhere"; error: string };

/** Shopify line: refuse a buy already held by another Shopify line, Galaxus or Decathlon. */
export async function refuseClaimedShopifyBuy(args: {
  shopifyLineItemId: string;
  stockxOrderNumber: string;
  stockxOrderId?: string | null;
}): Promise<ManualLinkRefusal | null> {
  const num = String(args.stockxOrderNumber ?? "").trim();
  if (!isRealStockxNumber(num)) return null;
  const other = await prisma.orderMatch.findFirst({
    where: { stockxOrderNumber: num, NOT: { shopifyLineItemId: args.shopifyLineItemId } },
    select: { shopifyOrderName: true },
  });
  if (other) return { code: "claimed_elsewhere", error: `StockX ${num} already linked to ${other.shopifyOrderName}` };
  const orderId = String(args.stockxOrderId ?? "").trim() || null;
  const claim = findStockxOrderClaim(await buildStockxOrderClaimIndex({ stockxOrderNumbers: [num], stockxOrderIds: [orderId] }), orderId, num);
  if (claim && claim.channel !== "shopify") {
    return { code: "claimed_elsewhere", error: `StockX ${num} already linked on ${claim.channel}` };
  }
  return null;
}

/**
 * Galaxus: the old purchase no longer backs this unit. Its StxPurchaseUnit (keyed by the buy, storing the Galaxus
 * order REFERENCE) is closed, but only the one of THIS order. Idempotent, never throws.
 */
export async function closeUnitsOfReplacedGalaxusBuy(args: {
  galaxusOrderRef: string;
  previous: { stockxOrderNumber?: string | null; stockxOrderId?: string | null };
  reason?: string;
}): Promise<number> {
  try {
    const where = aliveUnitsOfBuysWhere({
      stockxOrderNumbers: [args.previous.stockxOrderNumber],
      stockxOrderIds: [args.previous.stockxOrderId],
    });
    if (!where) return 0;
    const res = await (prisma as any).stxPurchaseUnit.updateMany({
      where: { ...where, galaxusOrderId: args.galaxusOrderRef },
      data: { cancelledAt: new Date(), cancelledReason: args.reason ?? "manual_relink_replaced" },
    });
    return Number(res?.count ?? 0);
  } catch (err: any) {
    console.warn("[STOCKX][MANUAL_LINK] close replaced unit failed:", err?.message ?? err);
    return 0;
  }
}
