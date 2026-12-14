import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadPostAlerts } from "@/lib/lostParcel/postAlerts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The parcels sent with La Poste that stopped moving (owner and SAV). */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, ...(await loadPostAlerts()) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message.slice(0, 200) : String(err) }, { status: 502 });
  }
}
