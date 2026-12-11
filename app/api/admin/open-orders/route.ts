import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadOpenOrders, type OpenOrderRow } from "@/lib/admin/openOrders";
import { bookTablesExist } from "@/lib/orderbook/book";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type OpenOrdersAnswer = { ok: true; at: string; rows: OpenOrderRow[]; truncated: boolean } | { ok: false; error: string };

const TTL_MS = 60_000;
let cached: { at: number; body: OpenOrdersAnswer } | null = null;

/** « Commandes ouvertes » (owner only): one read of the order book, the same answer served for a minute. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return NextResponse.json(cached.body, { headers: { "Cache-Control": "no-store" } });
  try {
    if (!(await bookTablesExist(prisma).catch(() => false))) {
      return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
    }
    const { rows, truncated } = await loadOpenOrders(prisma, new Date(now));
    const body: OpenOrdersAnswer = { ok: true, at: new Date(now).toISOString(), rows, truncated };
    cached = { at: now, body };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message.slice(0, 300) : String(err) }, { status: 500 });
  }
}
