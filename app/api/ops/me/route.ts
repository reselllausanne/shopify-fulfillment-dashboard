import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";

export const dynamic = "force-dynamic";

/**
 * The account role, and whether Emballage really ships (WAREHOUSE_SHIP_LIVE=1) or runs « à blanc » while /scan
 * still ships: the staff menu lists /scan until then. Read from the env here until lib/warehouse/config exposes it.
 */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false }, { status: 401 });
  return NextResponse.json({ ok: true, role, shipLive: process.env.WAREHOUSE_SHIP_LIVE === "1" });
}
