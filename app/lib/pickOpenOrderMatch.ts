import { isShopifyOrderMatchFresh } from "@/app/lib/shopifyMatchEligibility";

/**
 * One parcel can carry several pairs for several Shopify orders: they all share the parcel's AWB. The scan has to land
 * on the order that still waits, not on the first row found (an order already fulfilled hides the whole parcel).
 *
 * `closedOrderIds`: Shopify orders already fulfilled here, cancelled, refunded or voided.
 * Returns the first fresh order still open; when every order is closed or stale, the first row (the caller then
 * explains why nothing is left to do, as before). Oldest order first, so pairs are served in the order they were sold.
 */
export function pickOpenOrderMatch<T extends { shopifyOrderId: string; shopifyCreatedAt: Date | string | null }>(
  rows: T[],
  closedOrderIds: ReadonlySet<string>,
  now: Date = new Date()
): T | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => new Date(a.shopifyCreatedAt ?? 0).getTime() - new Date(b.shopifyCreatedAt ?? 0).getTime());
  return sorted.find((r) => isShopifyOrderMatchFresh(r.shopifyCreatedAt, now) && !closedOrderIds.has(r.shopifyOrderId)) ?? sorted[0];
}
