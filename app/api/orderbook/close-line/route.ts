import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, setUnitState } from "@/lib/orderbook/book";
import { OPEN_STATES, STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A Galaxus position the person cancelled in the supplier portal (Galaxus sends no message for it): the line is
 * closed in our copy of the order, its units still open leave the book as CANCELLED, the buyer stops looking at
 * it. When every line of the order is closed and nothing left, the order itself is cancelled. If it was invoiced,
 * the credit note follows (galaxus/edi/creditNote.ts). Auth: proxy.ts (admin or logistics); the role is the actor.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const unitId = String(body.unitId ?? "").trim();
  const reason = String(body.reason ?? "").trim().slice(0, 300);
  if (!unitId) return NextResponse.json({ ok: false, error: "Paire manquante." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });

  const unit = await prisma.orderBookUnit.findUnique({ where: { id: unitId } });
  if (!unit) return NextResponse.json({ ok: false, error: "Cette paire n'est pas dans le carnet." }, { status: 404 });
  if (unit.channel !== "GALAXUS_DIRECT" && unit.channel !== "GALAXUS_WAREHOUSE") {
    return NextResponse.json({ ok: false, error: "Seules les positions Galaxus se ferment ici. Pour Shopify ou Decathlon, annuler la ligne dans la boutique : le carnet suit." }, { status: 400 });
  }
  const now = new Date();
  const closedReason = `Annulée sur le portail Galaxus (${role}, ${now.toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich" })})${reason ? ` : ${reason}` : "."}`;
  try {
    await prisma.galaxusOrderLine.updateMany({ where: { id: unit.lineRef, closedAt: null }, data: { closedAt: now, closedReason } });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/closedAt/.test(message)) return NextResponse.json({ ok: false, error: "La colonne de fermeture de ligne n'existe pas encore sur cette base (migration à passer)." }, { status: 503 });
    throw err;
  }

  const siblings = await prisma.orderBookUnit.findMany({ where: { channel: unit.channel, lineRef: unit.lineRef, state: { in: [...OPEN_STATES] } }, orderBy: { unitIndex: "asc" } });
  const moved = [];
  for (const u of siblings) {
    moved.push(await setUnitState(prisma, { unitId: u.id, state: "CANCELLED", source: "OPERATOR", actor: role, note: `Position annulée sur le portail Galaxus.${reason ? ` ${reason}` : ""}` }));
  }

  // The order itself, when nothing of it is left.
  let orderCancelled = false;
  const line = await prisma.galaxusOrderLine.findUnique({ where: { id: unit.lineRef }, select: { orderId: true } });
  if (line) {
    const order = await prisma.galaxusOrder.findUnique({
      where: { id: line.orderId },
      select: { id: true, cancelledAt: true, archivedAt: true, lines: { select: { closedAt: true, warehouseMarkedShippedAt: true } }, shipments: { select: { id: true }, take: 1 } },
    });
    if (order && !order.cancelledAt && !order.archivedAt && order.shipments.length === 0 && order.lines.every((l) => l.closedAt && !l.warehouseMarkedShippedAt)) {
      await prisma.galaxusOrder.update({ where: { id: order.id }, data: { cancelledAt: now, cancelReason: closedReason } });
      orderCancelled = true;
    }
  }

  return NextResponse.json(
    {
      ok: true,
      closed: moved.length,
      orderCancelled,
      moved: moved.map((u) => ({ unitIndex: u.unitIndex, state: u.state, stateLabel: STATE_LABEL[u.state as UnitState] ?? u.state })),
      message: `${moved.length} paire${moved.length > 1 ? "s" : ""} sortie${moved.length > 1 ? "s" : ""} du carnet, position fermée chez nous${orderCancelled ? ", commande annulée chez nous" : ""}. Si elle était déjà facturée, l'avoir part par mail à la comptabilité Galaxus.`,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
