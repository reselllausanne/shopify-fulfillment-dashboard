import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadLatestPortalSummary, runPortalComparison } from "@/lib/galaxus/portalReports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_BYTES = 20 * 1024 * 1024;

/** The last comparison with the Galaxus supplier portal's exports. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  return NextResponse.json({ ok: true, summary: await loadLatestPortalSummary() }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * The two exports of the day (Item management → not sent positions, not delivered positions), as CSV files:
 * kept, compared with our base, the report kept. Nothing is written in the base, nothing is sent to Galaxus.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const form = await req.formData().catch(() => null);
  const notSent = form?.get("notSent");
  const notDelivered = form?.get("notDelivered");
  if (!(notSent instanceof File) || !(notDelivered instanceof File)) return NextResponse.json({ ok: false, error: "Les deux exports sont nécessaires : « not sent » et « not delivered »." }, { status: 400 });
  if (notSent.size > MAX_BYTES || notDelivered.size > MAX_BYTES) return NextResponse.json({ ok: false, error: "Fichier trop gros (20 Mo au plus)." }, { status: 413 });
  try {
    const summary = await runPortalComparison({ notSent: await notSent.text(), notDelivered: await notDelivered.text(), source: "upload", by: role });
    return NextResponse.json({ ok: true, summary });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 422 });
  }
}
