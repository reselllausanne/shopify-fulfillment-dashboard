import { NextResponse } from "next/server";
import { partnerHasDropshipping } from "./dropshipping";

/**
 * Server side of the dropshipping lock: the portal hides the pages (lib/partnerPortal/dropshipping.ts), this stops the
 * calls behind them (catalogue import, uploads, variant edits, enrichment) for a partner who was not granted the mode.
 * Returns the 403 to send, or null when the partner may go on. Reads only; the partner's own stock (deposit) is untouched.
 */
export function dropshippingGuard(session: { partnerKey?: string | null }): NextResponse | null {
  if (partnerHasDropshipping(session.partnerKey ?? null)) return null;
  return NextResponse.json({ error: "Le mode dropshipping n'est pas ouvert pour ce compte.", code: "DROPSHIPPING_LOCKED" }, { status: 403 });
}
