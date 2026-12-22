import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { readStockOverview, type StockOverview } from "@/lib/admin/stockOverview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TTL_MS = 60_000;
let cached: { at: number; body: StockOverview & { ok: true } } | null = null;

/** The warehouse in four numbers for the owner's home. One answer a minute. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return NextResponse.json(cached.body, { headers: { "Cache-Control": "no-store" } });
  const body = { ok: true as const, ...(await readStockOverview(undefined, new Date(now))) };
  cached = { at: now, body };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
