import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { getWarehouseDb } from "@/lib/warehouse/db";
import { listPartnerRequests, type PartnerRequestRow } from "@/lib/warehouse/pricing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type PartnerRequestReport = { requests: PartnerRequestRow[] };

/** What the depositors reported and nobody answered yet (wrong pair, wrong size, price to review): shown under Problèmes. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  try {
    const db = await getWarehouseDb();
    const requests = await listPartnerRequests(db, { status: "OPEN", limit: 100 });
    return NextResponse.json({ ok: true, requests } satisfies { ok: true } & PartnerRequestReport);
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
