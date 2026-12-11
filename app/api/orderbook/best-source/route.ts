import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist } from "@/lib/orderbook/book";
import { findBestSource, type BestSourceAnswer, type BestSourceOffer, type BestSourceResult } from "@/lib/orderbook/bestSource";
import { gtinKey } from "@/lib/orderbook/buyElsewhere";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type { BestSourceAnswer, BestSourceOffer, BestSourceResult };
export type BestSourceResponse = BestSourceResult | { ok: false; error: string };

const TTL_MS = 60_000;
const MAX_CACHED = 300;
const cache = new Map<string, { at: number; result: BestSourceResult }>();

/**
 * « Meilleure source » for one order line: every supplier we know with the pair in stock, cheapest first, what
 * it saves against StockX and the net margin of the sale (lib/orderbook/bestSource.ts). Read-only, staff only.
 *
 *   ?lineId=<order book unit id | CHANNEL:lineRef>
 *   ?gtin=<barcode>&size=<size>[&channel=SHOPIFY|GALAXUS|DECATHLON&sale=<price>&express=1]
 *
 * The same question within a minute is answered from memory.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });

  const url = new URL(req.url);
  const lineId = String(url.searchParams.get("lineId") ?? "").trim().slice(0, 200) || null;
  const rawGtin = String(url.searchParams.get("gtin") ?? "").replace(/\D/g, "");
  const size = String(url.searchParams.get("size") ?? "").trim().slice(0, 30) || null;
  const channel = String(url.searchParams.get("channel") ?? "").trim().slice(0, 30) || null;
  const saleRaw = String(url.searchParams.get("sale") ?? "").trim().replace(",", ".");
  const saleChf = saleRaw ? Number(saleRaw) : null;
  const express = ["1", "true", "oui"].includes(String(url.searchParams.get("express") ?? "").toLowerCase());

  if (!lineId && !rawGtin) return NextResponse.json({ ok: false, error: "Ligne ou code-barres manquant." }, { status: 400 });
  if (!lineId && !gtinKey(rawGtin)) return NextResponse.json({ ok: false, error: "Code-barres invalide (8 à 14 chiffres)." }, { status: 400 });
  if (saleChf != null && !(Number.isFinite(saleChf) && saleChf > 0 && saleChf < 100_000)) return NextResponse.json({ ok: false, error: "Prix de vente invalide." }, { status: 400 });

  const key = JSON.stringify([lineId, rawGtin, size, channel, saleChf, express]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return NextResponse.json(hit.result, { headers: { "Cache-Control": "no-store" } });

  try {
    if (lineId && !(await bookTablesExist(prisma).catch(() => false))) {
      return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
    }
    const answer = await findBestSource(prisma, { lineId, gtin: rawGtin || null, size, channel, saleChf, express });
    if (!answer.ok) return NextResponse.json({ ok: false, error: answer.error }, { status: answer.status });
    if (cache.size >= MAX_CACHED) cache.clear();
    cache.set(key, { at: Date.now(), result: answer });
    return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
