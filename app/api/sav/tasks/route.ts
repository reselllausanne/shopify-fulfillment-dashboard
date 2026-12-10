import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { gorgiasLinksForTasks } from "@/lib/sav/gorgiasLinks";
import { countOpenSavTasks, listSavTasks } from "@/lib/sav/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Work waiting for customer service. GET ?status=open|all (&order=#8101) ; ?count=1 for the menu.
 * `gorgias` maps a task to the Gorgias ticket of the order's customer when the connector is on and a ticket exists.
 */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  if (req.nextUrl.searchParams.get("count") === "1") {
    return NextResponse.json({ ok: true, open: await countOpenSavTasks().catch(() => 0) }, { headers: { "Cache-Control": "no-store" } });
  }
  const order = req.nextUrl.searchParams.get("order");
  const status = req.nextUrl.searchParams.get("status") === "open" ? "OPEN" : "ALL";
  try {
    const [items, open] = await Promise.all([listSavTasks({ status, orderNames: order ? [order] : undefined }), countOpenSavTasks()]);
    const gorgias = await gorgiasLinksForTasks(items.filter((t) => t.status === "OPEN"), { max: 10 }).catch(() => ({}) as Record<string, string>);
    return NextResponse.json({ ok: true, items, open, role, gorgias }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = /SavTask|does not exist/i.test(message);
    return NextResponse.json({ ok: false, error: missing ? "Les tâches SAV ne sont pas installées sur cette base (migration à passer)." : message }, { status: missing ? 503 : 500 });
  }
}
