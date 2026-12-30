"use client";

import type { ScanResult } from "@/app/lib/scanEngine/types";
import { judgeSurplus, type SurplusLookup, type SurplusVerdict } from "@/lib/warehouse/surplus";
import { whFetch } from "../emballage/origin";
import { whGet } from "./api";
import { factsFromScan } from "./surplusFacts";

/** The scan engine (`/api/scan-awb`), as every desk calls it: the same route, every fallback it has (live StockX too), marked as the warehouse. */
export async function runScanEngine(code: string): Promise<ScanResult> {
  const res = await whFetch("/api/scan-awb", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, scanSessionKey: null }), cache: "no-store" });
  return (await res.json().catch(() => ({ ok: false, status: "ERROR", awb: code, match: null }))) as ScanResult;
}

/**
 * The verdict on a pair in hand: wanted by an open order, or ours to put in stock (and why). The order book's side comes
 * from the server (`shipping/surplus`); the judge is the shared pure function. Called after the engine ran, never
 * before: its live StockX fallback may link the buy to an open order.
 */
export async function surplusVerdict(code: string, scan: ScanResult | null): Promise<SurplusVerdict> {
  const facts = factsFromScan(scan);
  // No answer from the order book stops here (the caller shows the error): « no order » must be a fact, not a silence.
  const lookup = await whGet<SurplusLookup>("shipping/surplus", { code, sku: facts.inbound?.sku ?? undefined, size: facts.inbound?.size ?? undefined });
  return judgeSurplus(code, { bookHits: lookup.hits, facts, catalogGtin: lookup.catalogGtin });
}
