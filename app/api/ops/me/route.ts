import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false }, { status: 401 });
  return NextResponse.json({ ok: true, role });
}
