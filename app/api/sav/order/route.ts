import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { savDecidesAloneNow } from "@/lib/sav/actionRules";
import { isSavActionsEnabled, listSavActions } from "@/lib/sav/actions";
import { galaxusRefOfQuery, loadGalaxusFiles, loadGalaxusFilesByEmail, type GalaxusFile } from "@/lib/sav/galaxusFile";
import { loadOrderFiles, toOrderSearch } from "@/lib/sav/orderFile";
import { listSavRequests } from "@/lib/sav/requests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

/**
 * SAV order file (read-only). Auth: proxy.ts (admin, sav or logistics).
 * A Galaxus order number (9 digits) reads our Galaxus orders; an e-mail reads the shop and the Galaxus direct orders.
 */
export async function GET(req: NextRequest) {
  // The cases the rules mark "ask the owner": the SAV does them herself unless SAV_DECIDES_ALONE=0 (actionRules.ts).
  const role = await getOpsRoleFromRequest(req);
  const decidesAlone = role === "admin" || (role === "sav" && savDecidesAloneNow());
  const q = req.nextUrl.searchParams.get("q") ?? "";
  const deadline = req.nextUrl.searchParams.get("deadline");
  const galaxusRef = galaxusRefOfQuery(q);
  if (!toOrderSearch(q) && !galaxusRef) {
    return NextResponse.json({ ok: false, error: "Saisir un numéro de commande (#8101, ou les 9 chiffres d'une commande Galaxus) ou l'e-mail du client." }, { status: 400 });
  }
  let galaxus: GalaxusFile[] = [];
  try {
    galaxus = galaxusRef ? await loadGalaxusFiles([galaxusRef]) : isEmail(q) ? await loadGalaxusFilesByEmail(q) : [];
  } catch (err) {
    console.error("[sav] galaxus file:", (err as Error)?.message ?? err);
  }
  // A Galaxus number found: the shop has nothing under it.
  if (galaxusRef && galaxus.length) {
    return NextResponse.json({ ok: true, actionsEnabled: isSavActionsEnabled(), decidesAlone, files: [], galaxus }, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const files = toOrderSearch(q) ? await loadOrderFiles(q, { customerDeadline: deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? `${deadline}T23:59:59Z` : null }) : [];
    // Questions already asked and actions already done on these orders: nobody does the same thing twice.
    const names = files.map((f) => f.order.name);
    const [requests, actions] = files.length ? await Promise.all([listSavRequests({ orderNames: names }).catch(() => []), listSavActions(names).catch(() => [])]) : [[], []];
    return NextResponse.json(
      {
        ok: true,
        actionsEnabled: isSavActionsEnabled(), decidesAlone,
        files: files.map((f) => ({ ...f, requests: requests.filter((r) => r.orderName === f.order.name), actions: actions.filter((a) => a.orderName === f.order.name) })),
        galaxus,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[sav] order file:", (err as Error)?.message ?? err);
    if (galaxus.length) return NextResponse.json({ ok: true, actionsEnabled: isSavActionsEnabled(), decidesAlone, files: [], galaxus }, { headers: { "Cache-Control": "no-store" } });
    return NextResponse.json({ ok: false, error: "La boutique n'a pas répondu : réessayer dans un instant." }, { status: 502 });
  }
}
