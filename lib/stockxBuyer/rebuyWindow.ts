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

/** Shopify line-item fulfillmentStatus. PARTIALLY_FULFILLED on the order is not this. */
export function lineIsFulfilled(status: string | null | undefined): boolean {
  return String(status ?? "").trim().toUpperCase() === "FULFILLED";
}
