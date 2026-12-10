import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { savActions } from "@/lib/sav/actionsLive";
import { actionFailure, readActionInput } from "./shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Do one SAV action in the shop (cancel, refund, goodwill, address, return refund). Refused unless SAV_ACTIONS_ENABLED
 * is set; the rules are checked again on the live order; opKey makes a retry the same action.
 */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const input = body ? readActionInput(body) : null;
  if (!input || !body) return NextResponse.json({ ok: false, error: "Demande illisible." }, { status: 400 });
  try {
    const done = await savActions.execute({ ...input, opKey: String(body.opKey ?? ""), notifyCustomer: body.notifyCustomer !== false, note: body.note ? String(body.note) : null, expectedAmount: typeof body.expectedAmount === "number" ? body.expectedAmount : null }, role);
    return NextResponse.json({ ok: true, ...done });
  } catch (err) {
    return actionFailure(err, "execute");
  }
}
