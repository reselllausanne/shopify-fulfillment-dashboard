import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist } from "@/lib/orderbook/book";
import { syncBookFromStockxBuying } from "@/lib/orderbook/stockxSync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Order book: read the StockX accounts' buying lists now and write their word (delivered, shipped, cancelled)
 * into the book. `{ dryRun: true }` says what would change without writing. Auth: proxy.ts.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
  try {
    const r = await syncBookFromStockxBuying(prisma, { dryRun: body.dryRun === true, actor: role });
    if (!r.accounts) return NextResponse.json({ ...r, error: r.errors[0] ?? "Aucun compte StockX lisible." }, { status: 503 });
    return NextResponse.json(r, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
