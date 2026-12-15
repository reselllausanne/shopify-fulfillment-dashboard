import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { bookTablesExist, findUnitsByCode, historyOf } from "@/lib/orderbook/book";
import { CHANNELS, STATE_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const label = (s: string) => STATE_LABEL[s as UnitState] ?? s;

/**
 * Order book: the history of one line (?channel=&lineRef=) or of everything a code names (?code=).
 * Read-only. Auth: proxy.ts (admin or logistics).
 */
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const channel = p.get("channel") ?? "";
  const lineRef = p.get("lineRef") ?? "";
  const code = (p.get("code") ?? "").trim();
  if (!code && !(CHANNELS.includes(channel as Channel) && lineRef)) {
    return NextResponse.json({ ok: false, error: "Donner un code, ou un canal et une ligne." }, { status: 400 });
  }
  if (!(await bookTablesExist(prisma).catch(() => false))) {
    return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });
  }
  const units = code
    ? await Promise.all((await findUnitsByCode(prisma, code)).slice(0, 20).map((h) => historyOf(prisma, { unitId: h.unit.id }))).then((r) => r.flat())
    : await historyOf(prisma, { channel: channel as Channel, lineRef });
  return NextResponse.json(
    {
      ok: true,
      units: units.map((u) => ({
        id: u.id,
        channel: u.channel,
        orderRef: u.orderRef,
        lineRef: u.lineRef,
        unitIndex: u.unitIndex,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        state: u.state,
        stateLabel: label(u.state),
        stateAt: u.stateAt.toISOString(),
        stateSource: u.stateSource,
        supplierName: u.supplierName,
        supplierRef: u.supplierRef,
        tracking: u.tracking,
        outTracking: u.outTracking,
        note: u.note,
        firstSeenAt: u.firstSeenAt.toISOString(),
        lastSeenAt: u.lastSeenAt.toISOString(),
        events: u.events.map((e) => ({
          id: e.id,
          at: e.at.toISOString(),
          kind: e.kind,
          source: e.source,
          actor: e.actor,
          fromState: e.fromState,
          toState: e.toState,
          toStateLabel: e.toState ? label(e.toState) : null,
          note: e.note,
        })),
      })),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
