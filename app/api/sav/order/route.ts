import { NextRequest, NextResponse } from "next/server";
import { loadOrderFiles, toOrderSearch } from "@/lib/sav/orderFile";
import { listSavRequests } from "@/lib/sav/requests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** SAV order file (read-only). Auth: proxy.ts (admin, sav or logistics). */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  const deadline = req.nextUrl.searchParams.get("deadline");
  if (!toOrderSearch(q)) {
    return NextResponse.json({ ok: false, error: "Saisir un numéro de commande (ex. #8101) ou l'e-mail du client." }, { status: 400 });
  }
  try {
    const files = await loadOrderFiles(q, { customerDeadline: deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? `${deadline}T23:59:59Z` : null });
    // Questions already asked about these orders, so nobody asks twice and the answer is seen here.
    const requests = files.length ? await listSavRequests({ orderNames: files.map((f) => f.order.name) }).catch(() => []) : [];
    return NextResponse.json(
      { ok: true, files: files.map((f) => ({ ...f, requests: requests.filter((r) => r.orderName === f.order.name) })) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[sav] order file:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La boutique n'a pas répondu : réessayer dans un instant." }, { status: 502 });
  }
}
