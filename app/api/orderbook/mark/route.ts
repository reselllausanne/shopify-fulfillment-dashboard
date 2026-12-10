import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, setUnitState } from "@/lib/orderbook/book";
import { CHANNELS, STATE_LABEL, UNIT_STATES, type Channel, type UnitState } from "@/lib/orderbook/types";
import { openReturnDecisionTask } from "@/lib/sav/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What a screen may write: the steps a person or a scan sees with their own eyes. */
// ARRIVED: a person saw the parcel at the warehouse before the supplier (or its mails) said so.
const WRITABLE: readonly UnitState[] = ["ARRIVED", "PICKED", "PACKED", "LABELLED", "HANDED_OVER", "CANCELLED", "RETURNED"];

/**
 * Order book: a scan or a person moves units of one line (`unitIndex` given: that unit only; absent: every
 * unit still open, oldest first, up to `quantity`). Auth: proxy.ts (admin or logistics); the role is the actor.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const channel = String(body.channel ?? "");
  const lineRef = String(body.lineRef ?? "").trim();
  const state = String(body.state ?? "") as UnitState;
  const source = body.source === "OPERATOR" ? "OPERATOR" : "SCAN";
  const unitIndex = body.unitIndex === undefined || body.unitIndex === null ? null : Number(body.unitIndex);
  const quantity = Math.max(1, Math.min(99, Number(body.quantity ?? 1) || 1));
  const note = body.note ? String(body.note).slice(0, 500) : null;
  const outTracking = body.outTracking ? String(body.outTracking).trim().slice(0, 80) : null;
  if (!CHANNELS.includes(channel as Channel) || !lineRef) return NextResponse.json({ ok: false, error: "Canal ou ligne manquant." }, { status: 400 });
  if (!UNIT_STATES.includes(state) || !WRITABLE.includes(state)) return NextResponse.json({ ok: false, error: "État non autorisé depuis un écran." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });

  const units = await prisma.orderBookUnit.findMany({
    where: { channel, lineRef, ...(unitIndex !== null ? { unitIndex } : {}) },
    orderBy: { unitIndex: "asc" },
  });
  if (!units.length) return NextResponse.json({ ok: false, error: "Cette ligne n'est pas dans le carnet." }, { status: 404 });
  // Without a unit index: the open units first, then (when more are asked) the ones already labelled.
  const rank = (s: string) => (["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED"].includes(s) ? 0 : s === state ? 2 : 1);
  const chosen = unitIndex !== null ? units : [...units].sort((a, b) => rank(a.state) - rank(b.state) || a.unitIndex - b.unitIndex).filter((u) => u.state !== "CANCELLED" || state === "CANCELLED").slice(0, quantity);
  const moved = [];
  for (const u of chosen) {
    moved.push(await setUnitState(prisma, { unitId: u.id, state, source, actor: role, note, outTracking }));
  }
  // A pair marked returned (a pair that never had a stock record: bought for this order) opens the customer-service
  // task too, so the person decides the refund. A failure here does not undo the mark.
  const savTasks: Array<{ id: string; title: string }> = [];
  if (state === "RETURNED") {
    for (const u of moved) {
      try {
        const t = await openReturnDecisionTask({
          channel: u.channel,
          orderRef: u.orderRef,
          unitId: u.id,
          lineId: u.lineRef,
          details: { seenBy: "ORDERBOOK", productName: u.productName, sizeLabel: u.sizeLabel, gtin: u.gtin, note, returnKind: "CUSTOMER_RETURN" },
          by: role,
        });
        savTasks.push({ id: t.id, title: t.title });
      } catch (err) {
        console.error("[sav] tâche de retour non ouverte:", err instanceof Error ? err.message : String(err));
      }
    }
  }
  return NextResponse.json(
    { ok: true, moved: moved.map((u) => ({ unitIndex: u.unitIndex, state: u.state, stateLabel: STATE_LABEL[u.state as UnitState] ?? u.state })), savTasks },
    { headers: { "Cache-Control": "no-store" } }
  );
}
