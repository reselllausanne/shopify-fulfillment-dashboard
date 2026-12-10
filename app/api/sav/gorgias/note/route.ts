import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { GORGIAS_WRITES_OFF, addInternalNote, canWriteGorgias } from "@/lib/sav/gorgias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** An internal note on a Gorgias ticket ({ ticketId, text }). Refused unless SAV_ACTIONS_ENABLED=1 and Gorgias is configured. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "JSON invalide" }, { status: 400 });
  }
  if (!canWriteGorgias()) return NextResponse.json({ ok: false, error: GORGIAS_WRITES_OFF }, { status: 403 });
  const text = String(body.text ?? "").trim();
  const signed = `${text}\n\n(${role === "admin" ? "Théo" : role === "sav" ? "SAV" : "Entrepôt"}, depuis l'app)`;
  const res = await addInternalNote(String(body.ticketId ?? ""), signed);
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: 502 });
  return NextResponse.json({ ok: true, ...res.data });
}
