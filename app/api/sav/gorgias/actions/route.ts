import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { gorgiasActions } from "@/lib/sav/gorgiasActions";
import { gorgiasFailure, readBody } from "./shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Send a note or a reply on a Gorgias ticket, after its preview. Refused unless SAV_ACTIONS_ENABLED is set; the
 * ticket is read again first; `opKey` makes a retry the same message; `expectedTo` is the address the preview showed.
 */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const input = readBody(body);
  if (!input || !body) return NextResponse.json({ ok: false, error: "Demande illisible." }, { status: 400 });
  try {
    const done = await gorgiasActions.execute({ ...input, opKey: String(body.opKey ?? ""), expectedTo: typeof body.expectedTo === "string" ? body.expectedTo : null }, role);
    return NextResponse.json({ ok: true, ...done });
  } catch (err) {
    return gorgiasFailure(err, "execute");
  }
}
