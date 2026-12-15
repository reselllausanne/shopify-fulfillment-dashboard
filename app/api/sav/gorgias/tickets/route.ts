import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { GORGIAS_NOT_CONFIGURED, gorgiasEnvStatus, gorgiasReadCache, listOpenTickets, searchTicketsByEmail } from "@/lib/sav/gorgias";
import { isEmail } from "@/lib/sav/gorgiasEnv";
import { customerEmailForOrder } from "@/lib/sav/gorgiasLinks";
import { normalizeOrderName } from "@/lib/sav/orderFacts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Gorgias tickets, read only. `?q=` an e-mail (that customer's tickets) or an order number (the tickets of the
 * order's customer, by the e-mail our order tables hold); nothing: the open tickets. `?email=` still works.
 * Answers may come from the screens' memory (a minute at most); `?fresh=1` (« Actualiser ») asks Gorgias again.
 */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const setup = gorgiasEnvStatus(process.env);
  const base = { configured: setup.configured, domain: setup.domain, missing: setup.missing };
  const headers = { "Cache-Control": "no-store" };
  if (!setup.configured) return NextResponse.json({ ok: false, ...base, error: GORGIAS_NOT_CONFIGURED }, { status: 503, headers });

  const sp = req.nextUrl.searchParams;
  const q = (sp.get("q") ?? sp.get("email") ?? "").trim();
  let email: string | null = null;
  let order: string | null = null;
  if (q && isEmail(q)) email = q.toLowerCase();
  else if (q) {
    order = /\d/.test(q) ? normalizeOrderName(q) : null;
    if (!order) return NextResponse.json({ ok: false, ...base, error: "Saisir l'e-mail du client ou un numéro de commande (ex. #8101)." }, { status: 400, headers });
    email = await customerEmailForOrder("SHOPIFY", order).catch(() => null);
    if (!email) {
      return NextResponse.json(
        { ok: true, ...base, items: [], email: null, order, note: `Pas d'e-mail client connu pour la commande ${order} dans nos tables : chercher avec l'e-mail du client.` },
        { headers }
      );
    }
  }
  const limit = Math.min(Math.max(Number(sp.get("limit") ?? 30) || 30, 1), 100);
  const reads = { cache: gorgiasReadCache, ...(sp.get("fresh") === "1" ? { maxAgeMs: 0 } : {}) };
  const res = email ? await searchTicketsByEmail(email, reads) : await listOpenTickets({ limit }, reads);
  if (!res.ok) return NextResponse.json({ ok: false, ...base, error: res.error }, { status: res.status === 429 ? 429 : 502, headers });
  return NextResponse.json({ ok: true, ...base, items: res.data, email, order }, { headers });
}
