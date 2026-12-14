import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, RelinkConflict, relinkUnitSupply, setUnitSupply } from "@/lib/orderbook/book";
import { lookupUnitTracking } from "@/lib/orderbook/mailTracking";
import { checkStockxPurchase, describePurchase } from "@/lib/orderbook/stockxCheck";
import { stockxOrderNumberOf } from "@/lib/orderbook/rules";
import { STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const CLOSED: readonly UnitState[] = ["CONFIRMED", "DELIVERED", "CANCELLED", "RETURNED"];

/**
 * Order book: a person corrects the automatic matching of one unit by giving the StockX order number of the
 * pair bought for it (`unitId`, `stockxOrderNumber`). The number is first read on the StockX account: unknown,
 * cancelled or unreadable, nothing is written. Then the link and what StockX says (parcel number, date, how far
 * it is) are written in the book. No channel table.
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

  const check = await checkStockxPurchase(number);
  if (!check.ok) {
    // Same number as the one on the pair and StockX does not list it: the StockX mails say what became of it.
    if (check.status === 404 && number === stockxOrderNumberOf(unit.supplierRef)) {
      const mail = await lookupUnitTracking(prisma, unitId, role);
      return NextResponse.json({ ok: mail.ok, [mail.ok ? "message" : "error"]: `StockX ne liste plus l'achat ${number}. ${mail.message}` }, { status: mail.ok ? 200 : 404 });
    }
    return NextResponse.json({ ok: false, error: check.error }, { status: check.status });
  }
  const p = check.purchase;
  if (p.word === "CANCELLED") return NextResponse.json({ ok: false, error: `Achat ${number} annulé chez StockX, rien n'a été modifié : ${describePurchase(p)}` }, { status: 409 });

  try {
    const r = await relinkUnitSupply(prisma, { unitId, stockxOrderNumber: number, actor: role });
    const from = r.released.map((u) => u.orderRef);
    const at = p.changedAt ?? new Date();
    const unitNow = await setUnitSupply(prisma, {
      unitId,
      source: "STOCKX",
      actor: role,
      ...(p.tracking ? { tracking: p.tracking } : {}),
      ...(p.eta ? { eta: p.eta } : {}),
      ...(p.purchasedAt ? { purchasedAt: p.purchasedAt } : {}),
      ...(p.word === "DELIVERED" ? { deliveredAt: at } : p.word === "SHIPPED" ? { shippedAt: at } : {}),
      note: `Vérifié sur StockX : ${describePurchase(p)}`,
    });
    // The cards and the scan read the channel copies of the purchase: give them StockX's word too, where one exists.
    const any = prisma as unknown as Record<string, { updateMany: (a: unknown) => Promise<unknown> } | undefined>;
    for (const table of ["galaxusStockxMatch", "orderMatch", "decathlonStockxMatch"]) {
      if (!p.statusKey) break;
      await any[table]?.updateMany({ where: { stockxOrderNumber: number }, data: { stockxStatus: p.statusKey, ...(p.tracking ? { stockxAwb: p.tracking } : {}) } }).catch(() => null);
    }
    return NextResponse.json(
      {
        ok: true,
        changed: r.changed,
        unit: { state: unitNow.state, stateLabel: STATE_LABEL[unitNow.state as UnitState] ?? unitNow.state, supplierRef: unitNow.supplierRef, tracking: unitNow.tracking },
        released: r.released.map((u) => ({ id: u.id, orderRef: u.orderRef, unitIndex: u.unitIndex })),
        message: `achat ${number} ${r.changed ? "relié" : "revérifié"}${from.length ? ` (repris à ${from.join(", ")})` : ""}. StockX : ${describePurchase(p)}`,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof RelinkConflict) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
