import { STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

/** Pure words about a customer pair on the supplier pages (no database, no React). */

/** Pure: a supplier line picked for a pair in this state is linked to it (the book takes the purchase). */
export function linksToOrder(state: string): boolean {
  return state === "ORDERED" || state === "IN_STOCK";
}

/** Pure: the state of a pair already supplied, in words (supplier and its reference when known). */
export function stateText(u: { state: string; supplierName?: string | null; supplierRef?: string | null }): string {
  const label = STATE_LABEL[u.state as UnitState] ?? u.state;
  const who = [u.supplierName, u.supplierRef].filter(Boolean).join(" ");
  return who && u.state !== "IN_STOCK" ? `${label} · ${who}` : label;
}
