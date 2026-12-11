import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { canWriteGorgias, getTicketDetail, gorgiasReadCache } from "@/lib/sav/gorgias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One Gorgias ticket with its messages, the order numbers it mentions and how a reply would go out. Read only.
 * May come from the screens' memory (30 s at most, forgotten after a note or a reply); `?fresh=1` (« Actualiser »)
 * asks Gorgias again.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const { id } = await ctx.params;
  if (!/^\d{1,12}$/.test(id)) return NextResponse.json({ ok: false, error: "Numéro de ticket invalide." }, { status: 400 });
  const res = await getTicketDetail(id, { cache: gorgiasReadCache, ...(req.nextUrl.searchParams.get("fresh") === "1" ? { maxAgeMs: 0 } : {}) });
  if (!res.ok) {
    const status = res.status === 400 || res.status === 404 || res.status === 429 || res.status === 503 ? res.status : 502;
    return NextResponse.json({ ok: false, error: res.error }, { status, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json({ ok: true, ticket: res.data, writesEnabled: canWriteGorgias(), canReply: role !== "logistics" }, { headers: { "Cache-Control": "no-store" } });
}
