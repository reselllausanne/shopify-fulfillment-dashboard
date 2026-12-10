import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadAubonneOpportunities } from "@/lib/aubonne/opportunity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Waiting orders the Aubonne shelf can serve, the visit list, and our sales Aubonne has in stock. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  try {
    const data = await loadAubonneOpportunities();
    return NextResponse.json({ ok: true, ...data }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
