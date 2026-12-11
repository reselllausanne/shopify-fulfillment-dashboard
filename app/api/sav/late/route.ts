import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { prisma } from "@/app/lib/prisma";
import { markLateInformed } from "@/lib/sav/late";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** "Client prévenu" from the SAV page: see lib/sav/late.ts. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { unitId?: unknown } | null;
  if (!body?.unitId) return NextResponse.json({ ok: false, error: "Paire manquante." }, { status: 400 });
  const r = await markLateInformed(prisma, { unitId: String(body.unitId) }, role);
  if (r.marked === 0) return NextResponse.json({ ok: false, error: "Paire introuvable." }, { status: 404 });
  return NextResponse.json({ ok: true, ...r });
}
