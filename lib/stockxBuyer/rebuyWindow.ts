/** How long a cancelled StockX buy stays eligible to rebuy. */
export const REBUY_WINDOW_DAYS = 60;

const DAY_MS = 86_400_000;

/**
 * Eligible when the Shopify order is inside the window, or the StockX cancel is.
 * An old order cancelled yesterday still qualifies. A cancel from last quarter does not.
 */
export function rebuyWindowAllows(input: {
  orderCreatedAt: number | null;
  cancelledAt: number | null;
  now: number;
  windowDays?: number;
}): { ok: boolean; reason: string } {
  const windowMs = (input.windowDays ?? REBUY_WINDOW_DAYS) * DAY_MS;
  const orderAge = input.orderCreatedAt == null ? null : input.now - input.orderCreatedAt;
  const cancelAge = input.cancelledAt == null ? null : input.now - input.cancelledAt;
  const orderOk = orderAge != null && orderAge <= windowMs;
  const cancelOk = cancelAge != null && cancelAge >= 0 && cancelAge <= windowMs;
  if (orderOk || cancelOk) return { ok: true, reason: cancelOk && !orderOk ? "cancel_in_window" : "order_in_window" };
  const orderDays = orderAge == null ? "na" : String(Math.floor(orderAge / DAY_MS));
  const cancelDays = cancelAge == null ? "na" : String(Math.floor(cancelAge / DAY_MS));
  return { ok: false, reason: `window orderDays=${orderDays} cancelDays=${cancelDays}` };
}

/**
 * Ledger key of one rebuy. The cancelled StockX order number is part of it: a rebuy is relinked
 * over the same `OrderMatch` row, so a SECOND cancellation of the same line produces a new key
 * and a fresh attempt instead of hitting the first rebuy's `bought` state for ever.
 */
export function rebuyJobKey(lineKey: string, matchId: string, cancelledStockxOrderNumber: string | null | undefined): string {
  const n = String(cancelledStockxOrderNumber ?? "")
    .trim()
    .replace(/[^A-Za-z0-9-]/g, "")
    .slice(0, 24);
  return `${lineKey}:rebuy:${matchId.slice(0, 8)}${n ? `:${n}` : ""}`;
}

/** Shopify line-item fulfillmentStatus. PARTIALLY_FULFILLED on the order is not this. */
export function lineIsFulfilled(status: string | null | undefined): boolean {
  return String(status ?? "").trim().toUpperCase() === "FULFILLED";
}
