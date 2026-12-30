"use client";

import type { ShippingRow } from "@/lib/warehouse/shipping";
import { askAgain } from "./again";

/**
 * The order book learns what a scan has just seen: a pair taken from its shelf (PICKED), put in a parcel
 * (PACKED), a parcel with its label (LABELLED). A channel reading never takes these back.
 */

export type BookStep = "PICKED" | "PACKED" | "LABELLED";
export type BookUnitRef = Pick<ShippingRow, "channel" | "lineRef" | "unitNo">;

export async function markBook(unit: BookUnitRef, state: BookStep, opts: { note?: string | null; outTracking?: string | null } = {}): Promise<{ ok: boolean; error?: string }> {
  try {
    const body = JSON.stringify({ channel: unit.channel, lineRef: unit.lineRef, unitIndex: unit.unitNo - 1, state, source: "SCAN", note: opts.note ?? null, outTracking: opts.outTracking ?? null });
    const res = await askAgain(() => fetch("/api/orderbook/mark", { method: "POST", headers: { "content-type": "application/json" }, body }));
    const d = ((await res.json().catch(() => ({}))) ?? {}) as { ok?: boolean; error?: string };
    return res.ok && d.ok ? { ok: true } : { ok: false, error: d.error || `Carnet non mis à jour (${res.status}).` };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message || "Carnet injoignable." };
  }
}
