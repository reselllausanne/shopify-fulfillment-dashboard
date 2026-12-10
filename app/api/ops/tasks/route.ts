import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { buildOpsTasks } from "@/lib/ops/opsTasks";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Real « À traiter » queue: tasks, auto log, buyer status. Staff only (admin + logistics). */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  try {
    const result = await buildOpsTasks();
    return NextResponse.json({ ok: true, role, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg.slice(0, 300) }, { status: 500 });
  }
}
