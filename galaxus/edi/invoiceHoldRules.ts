/**
 * What may be invoiced to Galaxus (Théo 2026-12-15): a unit is left off the invoice when we have not got the
 * pair (not shipped, not bought, not on our shelves) AND it cannot be bought (no seller, or far too expensive).
 * Invoicing it would end in a refund. Nothing is written down: a unit left off stays « not invoiced » and goes
 * on a later invoice once we have it.
 */

export type InvoiceBlocker = "NO_SELLER" | "TOO_EXPENSIVE" | "CANCELLED";

export type InvoiceLineFacts = {
  /** Units of the line we have: shipped, bought or taken from our shelves. */
  secured: number;
  /** Why the other units cannot be had; null when they can still be bought. */
  blocker: InvoiceBlocker | null;
};

export const BLOCKER_TEXT: Record<InvoiceBlocker, string> = {
  NO_SELLER: "aucun vendeur",
  TOO_EXPENSIVE: "prix d'achat beaucoup trop haut",
  CANCELLED: "annulée",
};

/** Units of this invoice that may go, out of the `requested` ones, when `invoiced` are already billed. */
export function invoicableQty(requested: number, invoiced: number, facts: InvoiceLineFacts | undefined): number {
  if (!facts || !facts.blocker) return requested;
  return Math.max(0, Math.min(requested, facts.secured - invoiced));
}

/** The blocker of a line from what is offered today: the cheapest price a supplier with stock asks. */
export function priceBlocker(cheapestChf: number | null, saleChf: number, maxLossPct: number): InvoiceBlocker | null {
  if (cheapestChf == null) return "NO_SELLER";
  return saleChf > 0 && cheapestChf > saleChf * (1 + maxLossPct) ? "TOO_EXPENSIVE" : null;
}

export type HeldLine = { productName: string; size: string | null; quantity: number; blocker: InvoiceBlocker };

export function heldText(held: HeldLine[]): string {
  const units = held.reduce((a, h) => a + h.quantity, 0);
  const lines = held.map((h) => `${h.quantity} × ${h.productName}${h.size ? ` (${h.size})` : ""} : ${BLOCKER_TEXT[h.blocker]}`);
  return `${units} unité(s) non facturée(s), on ne les a pas : ${lines.join(" ; ")}. Elles seront facturables une fois achetées ou expédiées.`;
}
