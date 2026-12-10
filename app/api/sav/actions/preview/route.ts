import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { savActions } from "@/lib/sav/actionsLive";
import { actionFailure, readActionInput } from "../shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What an action would do, and whether this person may do it. Reads only. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const input = body ? readActionInput(body) : null;
  if (!input) return NextResponse.json({ ok: false, error: "Demande illisible." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, preview: await savActions.preview(input, role) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return actionFailure(err, "preview");
  }
}
