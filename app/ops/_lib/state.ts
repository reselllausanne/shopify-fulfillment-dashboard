import type { LineState, Order } from "./types";

/** Order-level state = least advanced open line. Shipped/delivered lines are closed (spec §0.4). */
const PRIORITY: LineState[] = [
  "blocked",
  "to_buy",
  "incoming",
  "bought",
  "in_transit",
  "received",
  "warehouse_stock",
  "shipped",
  "delivered",
  "returned",
  "cancelled",
];

export function orderState(order: Order): LineState {
  let best = PRIORITY.length - 1;
  for (const l of order.lines) best = Math.min(best, PRIORITY.indexOf(l.state));
  return PRIORITY[best];
}

export const FULFILMENT_STEPS = ["Payée", "Achetée", "En transit", "Reçue", "Expédiée", "Livrée"];

export function stepOf(state: LineState): { current: number; failedAt?: number } {
  switch (state) {
    case "blocked":
      return { current: 1, failedAt: 1 };
    case "to_buy":
      return { current: 1 };
    case "incoming":
    case "bought":
      return { current: 2 };
    case "in_transit":
      return { current: 3 };
    case "received":
    case "warehouse_stock":
      return { current: 4 };
    case "shipped":
      return { current: 5 };
    case "delivered":
    case "returned":
      return { current: 6 };
    case "cancelled":
      return { current: 0, failedAt: 0 };
  }
}
