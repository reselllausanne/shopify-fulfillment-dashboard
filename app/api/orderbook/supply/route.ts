import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { bookTablesExist, setUnitSupply } from "@/lib/orderbook/book";
import { CHANNELS, OPEN_STATES, STATE_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";
import { runOpsAction } from "@/lib/ops/opsActions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const OPS_CHANNELS = new Set(["shopify", "galaxus_dd", "galaxus_wh"]);
const text = (v: unknown, max: number) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max) || null);
const date = (v: unknown): Date | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Order book: a person says where a pair comes from when the channels do not know (bought elsewhere, in a shop,
 * from a friend's stock). `unitIndex` given: that unit; absent: the first open unit without a purchase. With
 * `hold`, the automatic buyer is told to leave the line alone. Auth: proxy.ts (admin or logistics).
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const channel = String(body.channel ?? "");
  const lineRef = String(body.lineRef ?? "").trim();
  const unitIndex = body.unitIndex === undefined || body.unitIndex === null ? null : Number(body.unitIndex);
  const supplierName = text(body.supplierName, 80);
  const supplierRef = text(body.supplierRef, 120);
  const tracking = text(body.tracking, 80);
  const eta = date(body.eta);
  const purchasedAt = date(body.purchasedAt);
  const note = text(body.note, 500) ?? null;
  if (!CHANNELS.includes(channel as Channel) || !lineRef) return NextResponse.json({ ok: false, error: "Canal ou ligne manquant." }, { status: 400 });
  if (!supplierName && !supplierRef && !tracking) return NextResponse.json({ ok: false, error: "Donner au moins le fournisseur, la référence d'achat ou le numéro de colis." }, { status: 400 });
  if (eta === null && body.eta) return NextResponse.json({ ok: false, error: "Date de livraison promise illisible." }, { status: 400 });
  if (!(await bookTablesExist(prisma).catch(() => false))) return NextResponse.json({ ok: false, error: "Carnet de commandes non installé sur cette base." }, { status: 503 });

  const units = await prisma.orderBookUnit.findMany({ where: { channel, lineRef, ...(unitIndex !== null ? { unitIndex } : {}) }, orderBy: { unitIndex: "asc" } });
  if (!units.length) return NextResponse.json({ ok: false, error: "Cette ligne n'est pas dans le carnet." }, { status: 404 });
  const open = units.filter((u) => OPEN_STATES.includes(u.state as UnitState));
  const unit = unitIndex !== null ? units[0] : (open.find((u) => u.state === "ORDERED" || u.supplyCancelledAt) ?? open[0]);
  if (!unit) return NextResponse.json({ ok: false, error: "Plus aucune paire ouverte sur cette ligne." }, { status: 409 });

  const saved = await setUnitSupply(prisma, {
    unitId: unit.id,
    source: "OPERATOR",
    actor: role,
    supplierName,
    supplierRef,
    tracking,
    eta,
    purchasedAt: purchasedAt === undefined ? (unit.purchasedAt ?? new Date()) : purchasedAt,
    note,
  });

  // The automatic buyer must not buy on StockX what a person has bought elsewhere.
  let held: boolean | null = null;
  let holdError: string | null = null;
  const hold = body.hold && typeof body.hold === "object" ? (body.hold as Record<string, unknown>) : null;
  if (hold && OPS_CHANNELS.has(String(hold.channel)) && hold.lineKey && hold.orderRef) {
    try {
      const r = await runOpsAction({
        action: "hold",
        lineKey: String(hold.lineKey),
        channel: String(hold.channel) as "shopify" | "galaxus_dd" | "galaxus_wh",
        orderRef: String(hold.orderRef).slice(0, 64),
        by: `${role}:commandes`,
        reason: `Achetée ailleurs : ${[supplierName, supplierRef].filter(Boolean).join(" ")}`.trim(),
      });
      held = r.ok;
      holdError = r.ok ? null : r.error;
    } catch (err) {
      held = false;
      holdError = err instanceof Error ? err.message : String(err);
    }
  }

  return NextResponse.json(
    {
      ok: true,
      unit: { unitIndex: saved.unitIndex, state: saved.state, stateLabel: STATE_LABEL[saved.state as UnitState] ?? saved.state, supplierName: saved.supplierName, supplierRef: saved.supplierRef, tracking: saved.tracking, eta: saved.eta },
      held,
      holdError,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
