import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { prisma } from "@/app/lib/prisma";
import { LATE_HANDLED_DAYS, LATE_HANDLED_KIND } from "@/lib/sav/late";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** "Client prévenu": the late pair leaves the list for a few days, and comes back if it still has not arrived. Nothing is sent. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { unitId?: unknown } | null;
  const unit = body?.unitId ? await prisma.orderBookUnit.findUnique({ where: { id: String(body.unitId) } }) : null;
  if (!unit) return NextResponse.json({ ok: false, error: "Paire introuvable." }, { status: 404 });
  await prisma.savTask.create({
    data: {
      kind: LATE_HANDLED_KIND,
      orderName: unit.orderRef,
      channel: unit.channel,
      orderRef: unit.orderRef,
      unitId: unit.id,
      title: `Retard suivi : ${unit.productName}`,
      status: "DONE",
      decision: `Client prévenu. La ligne revient dans ${LATE_HANDLED_DAYS} jours si la paire n'est pas arrivée.`,
      decidedBy: role,
      decidedAt: new Date(),
      createdBy: role,
    },
  });
  return NextResponse.json({ ok: true });
}
