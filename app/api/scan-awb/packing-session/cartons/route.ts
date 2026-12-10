import { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { addEntry, listOpenEntries, releaseEntries } from "@/lib/packing/cartons";
import { json, readEntry, readRefs, readStation, unavailable } from "@/lib/packing/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Open cartons, shared by every packing station (the /scan screen and the warehouse Emballage desk).
 * The server is the truth; the browsers keep a copy only to work when this answers 503 (tables not installed,
 * or the database unreachable). Auth: proxy.ts (/api/scan-awb: admin or logistics).
 *
 *   GET     every pair of every open carton
 *   POST    { station, boxKey, boxLabel, entry }  a pair enters this station's carton; 409 names the carton and
 *           the station that already hold it (same unit of the order line, same shelf pair, same label)
 *   DELETE  { station, refs }                     pairs taken out by hand: free again
 *   close   see ./close/route.ts
 */

export async function GET() {
  try {
    const open = await listOpenEntries(prisma);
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
  const entry = readEntry(body?.entry);
  if (!station) return json({ ok: false, error: "Poste manquant." }, 400);
  if (!entry) return json({ ok: false, error: "Paire illisible : ligne, commande et position requises." }, 400);
  const boxKey = String(body?.boxKey ?? entry.boxKey ?? "legacy").trim().slice(0, 80) || "legacy";
  const boxLabel = String(body?.boxLabel ?? entry.boxLabel ?? boxKey).trim().slice(0, 120) || boxKey;
  try {
    const added = await addEntry(prisma, { station, boxKey, boxLabel, entry: { ...entry, boxKey, boxLabel } });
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
