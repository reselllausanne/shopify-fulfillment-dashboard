import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadPortalStatus } from "@/lib/galaxus/portalDownload";
import { loadLatestPortalSummary } from "@/lib/galaxus/portalReports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The last daily comparison with the Galaxus supplier portal, and whether the download still works. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const [summary, status] = await Promise.all([loadLatestPortalSummary(), loadPortalStatus()]);
  return NextResponse.json({ ok: true, summary, status }, { headers: { "Cache-Control": "no-store" } });
}
