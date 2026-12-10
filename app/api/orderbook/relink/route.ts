import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, RelinkConflict, relinkUnitSupply } from "@/lib/orderbook/book";
import { stockxOrderNumberOf } from "@/lib/orderbook/rules";
import { STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CLOSED: readonly UnitState[] = ["CONFIRMED", "DELIVERED", "CANCELLED", "RETURNED"];

/**
 * Order book: a person corrects the automatic matching of one unit by giving the StockX order number of the
 * pair bought for it (`unitId`, `stockxOrderNumber`). Written in the book only: no channel table, no StockX call.
 * When another unit still waiting carried that number, the purchase moves and that unit goes back to "ordered".
 * Auth: proxy.ts (admin or logistics); the role is the actor.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const unitId = String(body.unitId ?? "").trim();
  const number = stockxOrderNumberOf(body.stockxOrderNumber);
  if (!unitId) return NextResponse.json({ ok: false, error: "Paire manquante." }, { status: 400 });
  if (!number) return NextResponse.json({ ok: false, error: "Numéro d'achat StockX illisible (attendu : 03-XXXXXXXXXX)." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });

  const unit = await prisma.orderBookUnit.findUnique({ where: { id: unitId } });
  if (!unit) return NextResponse.json({ ok: false, error: "Cette paire n'est pas dans le carnet." }, { status: 404 });
  if (CLOSED.includes(unit.state as UnitState)) return NextResponse.json({ ok: false, error: `Paire déjà ${(STATE_LABEL[unit.state as UnitState] ?? unit.state).toLowerCase()} : plus rien à relier.` }, { status: 409 });

  try {
    const r = await relinkUnitSupply(prisma, { unitId, stockxOrderNumber: number, actor: role });
    const from = r.released.map((u) => u.orderRef);
    return NextResponse.json(
      {
        ok: true,
        changed: r.changed,
        unit: { state: r.unit.state, stateLabel: STATE_LABEL[r.unit.state as UnitState] ?? r.unit.state, supplierRef: r.unit.supplierRef, tracking: r.unit.tracking },
        released: r.released.map((u) => ({ id: u.id, orderRef: u.orderRef, unitIndex: u.unitIndex })),
        message: !r.changed ? "déjà relié à cet achat." : `achat ${number} relié${from.length ? ` (repris à ${from.join(", ")})` : ""}.`,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof RelinkConflict) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
