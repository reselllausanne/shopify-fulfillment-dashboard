import { extractAwbFromTrackingUrl } from "@/app/lib/stockxTracking";

/**
 * The StockX order page, read the way the parcel number backfill does (through a real browser when StockX
 * refuses the plain request). Null when the page could not be read.
 */
export async function readOrderPage(
  tokens: Array<{ token: string }>,
  ids: { chainId: string; orderId: string }
): Promise<{ tracking: string | null } | null> {
  const { fetchBuyOrder } = await import("@/lib/stockxAwbBackfill");
  for (const { token } of tokens) {
    try {
      const r = await fetchBuyOrder(token, ids.chainId, ids.orderId);
      const order = r.buyOrder as { shipping?: { shipment?: { trackingUrl?: string | null } | null } | null } | null;
      if (order) return { tracking: extractAwbFromTrackingUrl(order.shipping?.shipment?.trackingUrl ?? null) };
    } catch {
      // next account
    }
  }
  return null;
}
