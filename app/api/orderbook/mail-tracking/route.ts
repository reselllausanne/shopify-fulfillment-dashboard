import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist } from "@/lib/orderbook/book";
import { lookupUnitTracking, mailboxConfigured } from "@/lib/orderbook/mailTracking";
import { STATE_LABEL, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Order book: read the order mailbox about one pair's purchase (parcel number, supplier's last word). Auth: proxy.ts. */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const unitId = String(body.unitId ?? "").trim();
  if (!unitId) return NextResponse.json({ ok: false, error: "Paire manquante." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
  if (!mailboxConfigured()) return NextResponse.json({ ok: false, error: "Boîte mail de commande non configurée sur ce serveur." }, { status: 503 });
  try {
    const r = await lookupUnitTracking(prisma, unitId, role);
    return NextResponse.json(
      { ok: r.ok, message: r.message, hit: r.hit ? { tracking: r.hit.tracking, carrier: r.hit.carrier, from: r.hit.from, subject: r.hit.subject, at: r.hit.at } : null, status: r.status, unit: r.unit ? { state: r.unit.state, stateLabel: STATE_LABEL[r.unit.state as UnitState] ?? r.unit.state, tracking: r.unit.tracking, eta: r.unit.eta } : null },
      { status: r.ok ? 200 : 404, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
