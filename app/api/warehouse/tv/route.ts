import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { readTvBoardCached } from "@/lib/warehouseTv/source";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (status: number, code: string, message: string) => NextResponse.json({ ok: false, error: { code, message, details: null } }, { status, headers: NO_STORE });

/** The wall screen of the warehouse (read only): counters, oldest lines, shipped today, arrivals. Same envelope as the warehouse API. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return refuse(401, "UNAUTHORIZED", "Connexion requise.");
  try {
    const board = await readTvBoardCached();
    if (!board) return refuse(503, "NOT_INSTALLED", "Carnet de commandes non installé sur cette base.");
    return NextResponse.json({ ok: true, data: board }, { headers: NO_STORE });
  } catch (err) {
    console.error("[warehouse] GET /tv:", (err as Error)?.message ?? err);
    return refuse(500, "INTERNAL", "Écran indisponible pour le moment.");
  }
}
