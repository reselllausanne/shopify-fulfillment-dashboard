import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { gorgiasActions } from "@/lib/sav/gorgiasActions";
import { gorgiasFailure, readBody } from "../shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What a note or a reply would write, to whom, and whether this person may send it. Reads only. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const input = readBody(await req.json().catch(() => null));
  if (!input) return NextResponse.json({ ok: false, error: "Demande illisible." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, preview: await gorgiasActions.preview(input, role) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return gorgiasFailure(err, "preview");
  }
}
