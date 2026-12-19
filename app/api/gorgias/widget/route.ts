import { NextRequest, NextResponse } from "next/server";
import { widgetCaller, widgetToken } from "@/lib/gorgias/widgetAuth";
import { buildGorgiasWidget } from "@/lib/sav/gorgiasWidget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The card beside a Gorgias ticket. Gorgias calls GET …/api/gorgias/widget?email={{ticket.customer.email}}&ticket={{ticket.id}}
 * with "Authorization: Bearer <GORGIAS_WIDGET_TOKEN>" (docs/sav/GORGIAS-WIDGET.md). Read-only; answers within Gorgias's 5 s.
 * Public path in proxy.ts, gated here by the token or a staff session.
 */
export async function GET(req: NextRequest) {
  const caller = await widgetCaller(req);
  if (!caller) return NextResponse.json({ ok: false, error: widgetToken() ? "Non autorisé." : "GORGIAS_WIDGET_TOKEN absent sur le serveur." }, { status: widgetToken() ? 401 : 503 });
  const email = req.nextUrl.searchParams.get("email") ?? "";
  try {
    const widget = await buildGorgiasWidget(email, { ticketId: req.nextUrl.searchParams.get("ticket") });
    return NextResponse.json({ ok: true, ...widget }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[gorgias widget]", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "Lecture impossible : réessayer dans un instant." }, { status: 500 });
  }
}
