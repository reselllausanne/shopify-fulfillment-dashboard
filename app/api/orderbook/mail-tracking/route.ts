import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, cancelUnitSupply, setUnitSupply } from "@/lib/orderbook/book";
import { checkStockxPurchase, describePurchase } from "@/lib/orderbook/stockxCheck";
import { lookupUnitTracking, mailboxConfigured } from "@/lib/orderbook/mailTracking";
import { STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Order book: find one pair's parcel. A StockX purchase is read on the account first (status, dates, number when
 * StockX gives one); the order mailbox then fills the number StockX does not give. Auth: proxy.ts.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const unitId = String(body.unitId ?? "").trim();
  if (!unitId) return NextResponse.json({ ok: false, error: "Paire manquante." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
  try {
    // StockX first; when it cannot be read, the mails still can.
    const unit = await prisma.orderBookUnit.findUnique({ where: { id: unitId } });
    const ref = String(unit?.supplierRef ?? "").trim().toUpperCase();
    let stockx = "";
    let found = false;
    if (unit && /^\d{2}-[A-Z0-9]{4,20}$/.test(ref)) {
      const check = await checkStockxPurchase(ref);
      if (!check.ok) stockx = check.status === 404 ? `StockX ne trouve pas l'achat ${ref}.` : "StockX illisible pour le moment.";
      else {
        const p = check.purchase;
        stockx = `StockX : ${describePurchase(p)}.`;
        found = true;
        if (p.word === "CANCELLED") {
          const after = await cancelUnitSupply(prisma, { unitId, actor: role, note: `Achat annulé selon StockX (${p.statusKey}).` });
          return NextResponse.json({ ok: true, message: stockx, hit: null, status: null, unit: { state: after.state, stateLabel: STATE_LABEL[after.state as UnitState] ?? after.state, tracking: after.tracking, eta: after.eta } }, { headers: { "Cache-Control": "no-store" } });
        }
        const at = p.changedAt ?? new Date();
        await setUnitSupply(prisma, { unitId, source: "STOCKX", actor: role, ...(p.tracking ? { tracking: p.tracking } : {}), ...(p.eta ? { eta: p.eta } : {}), ...(p.purchasedAt ? { purchasedAt: p.purchasedAt } : {}), ...(p.word === "DELIVERED" ? { deliveredAt: at } : p.word === "SHIPPED" ? { shippedAt: at } : {}), note: `Vérifié sur StockX : ${describePurchase(p)}` });
      }
    }
    const mail = mailboxConfigured() ? await lookupUnitTracking(prisma, unitId, role) : null;
    const r = {
      ok: found || Boolean(mail?.ok),
      message: [stockx, mail?.message].filter(Boolean).join(" "),
      hit: mail?.hit ?? null,
      status: mail?.status ?? null,
      unit: mail?.unit ?? (await prisma.orderBookUnit.findUnique({ where: { id: unitId } })) ?? undefined,
    };
    return NextResponse.json(
      { ok: r.ok, message: r.message, hit: r.hit ? { tracking: r.hit.tracking, carrier: r.hit.carrier, from: r.hit.from, subject: r.hit.subject, at: r.hit.at } : null, status: r.status, unit: r.unit ? { state: r.unit.state, stateLabel: STATE_LABEL[r.unit.state as UnitState] ?? r.unit.state, tracking: r.unit.tracking, eta: r.unit.eta } : null },
      { status: r.ok ? 200 : 404, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
