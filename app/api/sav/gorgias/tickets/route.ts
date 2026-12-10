import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { gorgiasConfig, isGorgiasConfigured, listOpenTickets, searchTicketsByEmail } from "@/lib/sav/gorgias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Gorgias tickets: `?email=` for one customer, none for the open tickets. Read only. */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const configured = isGorgiasConfigured();
  const domain = gorgiasConfig()?.domain ?? null;
  const email = req.nextUrl.searchParams.get("email")?.trim() ?? "";
  const res = email ? await searchTicketsByEmail(email) : await listOpenTickets({ limit: Number(req.nextUrl.searchParams.get("limit") ?? 20) || 20 });
  if (!res.ok) return NextResponse.json({ ok: false, configured, domain, error: res.error }, { status: configured ? 502 : 503, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json({ ok: true, configured, domain, items: res.data }, { headers: { "Cache-Control": "no-store" } });
}
