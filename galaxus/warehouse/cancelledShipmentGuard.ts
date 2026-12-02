/** A cancelled Galaxus order must never get a parcel label or a DELR. Force does not bypass this. */
export const CANCELLED_ORDER_SHIP_MESSAGE = "Order cancelled — DELR and label refused";

export function shipmentBlockedByCancelledOrder(
  orders: Array<{ cancelledAt?: Date | string | null } | null | undefined>
): boolean {
  return orders.some((order) => Boolean(order?.cancelledAt));
}
