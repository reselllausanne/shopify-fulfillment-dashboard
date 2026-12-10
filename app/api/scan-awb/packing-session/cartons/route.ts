import { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { addEntry, listOpenEntries, releaseEntries } from "@/lib/packing/cartons";
import { json, readItem, readKind, readRefs, readStation, unavailable } from "@/lib/packing/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Open cartons, shared by every packing station (the /scan screen and the warehouse Emballage desk): the Galaxus
 * warehouse cartons (kind BOX) and the parcels of customer orders (kind ORDER: Shopify, Galaxus direct, Decathlon).
 * The server is the truth; the browsers keep a copy only to work when this answers 503 (tables not installed,
 * or the database unreachable). Auth: proxy.ts (/api/scan-awb: admin or logistics).
 *
 *   GET     ?kind=BOX|ORDER  every pair of every open carton (of that kind)
 *   POST    { station, item }  a pair enters an open carton (item: kind, channel, boxKey, boxLabel, orderKey,
 *           lineRef, unitIndex, unitId, labelCode, payload); 409 names the carton and the station that already
 *           hold it (same unit of the order line, same shelf pair, same label, or the order's parcel is open
 *           on another station)
 *   DELETE  { station, refs }  pairs taken out by hand: free again
 *   close   see ./close/route.ts
 */

export async function GET(req: NextRequest) {
  try {
    const open = await listOpenEntries(prisma, readKind(req.nextUrl.searchParams.get("kind")));
    if (!open.available) return unavailable();
    return json({ ok: true, available: true, entries: open.entries, at: new Date().toISOString() });
  } catch (err) {
    console.error("[PACKING-CARTONS] list failed:", err);
    return json({ ok: false, error: err instanceof Error ? err.message : "Lecture des cartons impossible." }, 500);
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const station = readStation(body?.station);
  const item = readItem(body?.item);
  if (!station) return json({ ok: false, error: "Poste manquant." }, 400);
  if (!item) return json({ ok: false, error: "Paire illisible : type, carton, ligne et position requis." }, 400);
  try {
    const added = await addEntry(prisma, { station, item });
    if (added.ok) return json({ ok: true, available: true, entry: added.entry });
    if (added.reason === "UNAVAILABLE") return unavailable();
    return json({ ok: false, available: true, error: added.conflict.message, conflict: added.conflict }, 409);
  } catch (err) {
    console.error("[PACKING-CARTONS] add failed:", err);
    return json({ ok: false, error: err instanceof Error ? err.message : "Paire non ajoutée." }, 500);
  }
}

export async function DELETE(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const station = readStation(body?.station);
  const refs = readRefs(body?.refs);
  if (!station) return json({ ok: false, error: "Poste manquant." }, 400);
  if (!refs.length) return json({ ok: false, error: "Aucune paire à retirer." }, 400);
  try {
    const out = await releaseEntries(prisma, { station, refs, reason: "REMOVED" });
    if (!out.available) return unavailable();
    return json({ ok: true, available: true, released: out.released });
  } catch (err) {
    console.error("[PACKING-CARTONS] remove failed:", err);
    return json({ ok: false, error: err instanceof Error ? err.message : "Paires non retirées." }, 500);
  }
}
