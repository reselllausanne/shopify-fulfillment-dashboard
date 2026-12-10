import { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { closeCarton } from "@/lib/packing/cartons";
import { json, readKind, readRefs, readStation, unavailable } from "@/lib/packing/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "The carton is sent": call it once the shipment is made (the finalize route answered). Its pairs are free of
 * every open carton and the carton takes no more. `refs` limits it to the pairs that really left (after a partial
 * failure the others stay open); without it every open pair of the carton leaves. The carton is named by `cartonId`
 * or, for this station's own, by `boxKey` (+ `channel`, `kind`: BOX by default). Works for the Galaxus warehouse
 * cartons (BOX) and for customer-order parcels (ORDER) alike. Nothing here creates a label or talks to a channel.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const station = readStation(body?.station);
  const refs = readRefs(body?.refs);
  const cartonId = String(body?.cartonId ?? "").trim() || null;
  const boxKey = String(body?.boxKey ?? "").trim() || null;
  const channel = String(body?.channel ?? "").trim() || null;
  const kind = readKind(body?.kind);
  if (!station) return json({ ok: false, error: "Poste manquant." }, 400);
  if (!cartonId && !boxKey && !refs.length) return json({ ok: false, error: "Carton à fermer manquant." }, 400);
  try {
    const out = await closeCarton(prisma, { station, cartonId, boxKey, channel, kind, ...(refs.length ? { refs } : {}) });
    if (!out.available) return unavailable();
    return json({ ok: true, available: true, released: out.released, closed: out.closed });
  } catch (err) {
    console.error("[PACKING-CARTONS] close failed:", err);
    return json({ ok: false, error: err instanceof Error ? err.message : "Carton non fermé." }, 500);
  }
}
