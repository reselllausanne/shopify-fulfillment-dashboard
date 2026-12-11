import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { runOpsAction, type OpsActionInput } from "@/lib/ops/opsActions";

export const dynamic = "force-dynamic";

const CHANNELS = new Set(["shopify", "galaxus_dd", "galaxus_wh"]);
const OWNER_LOSS_PCT = 10;

/**
 * Wired actions of the « À traiter » page (spec §0.10 E): release, hold, accept a cap.
 * Logistics may release / hold; a cap with more than 10 % loss needs the admin role.
 * From the warehouse screens (marker or by: "commandes") every action needs the admin role.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "JSON invalide" }, { status: 400 });
  }
  const action = String(body.action ?? "");
  // Asked from the warehouse screens (« Commandes »): every buyer action is the admin's (it can make the buyer pay).
  const fromWarehouse =
    String(req.headers.get("x-resell-origin") ?? "").trim().toLowerCase() === "warehouse" ||
    String(body.origin ?? "").trim().toLowerCase() === "warehouse" ||
    String(body.by ?? "") === "commandes";
  if (fromWarehouse && role !== "admin") {
    return NextResponse.json({ ok: false, error: "Action réservée à l'admin depuis l'entrepôt." }, { status: 403 });
  }
  const lineKey = String(body.lineKey ?? "");
  const channel = String(body.channel ?? "");
  const orderRef = String(body.orderRef ?? "").slice(0, 64);
  const by = `${role}:${String(body.by ?? "console").slice(0, 40)}`;
  if (!CHANNELS.has(channel) || !lineKey || !orderRef) {
    return NextResponse.json({ ok: false, error: "Paramètres manquants" }, { status: 400 });
  }
  let input: OpsActionInput;
  if (action === "release") input = { action, lineKey, channel: channel as OpsActionInput["channel"], orderRef, by };
  else if (action === "hold") input = { action, lineKey, channel: channel as OpsActionInput["channel"], orderRef, by, reason: String(body.reason ?? "") };
  else if (action === "accept_cap") {
    const lossPct = body.lossPct == null ? null : Number(body.lossPct);
    if (lossPct != null && lossPct > OWNER_LOSS_PCT && role !== "admin") {
      return NextResponse.json({ ok: false, error: `Perte > ${OWNER_LOSS_PCT} % : décision admin` }, { status: 403 });
    }
    input = {
      action,
      lineKey,
      channel: channel as OpsActionInput["channel"],
      orderRef,
      by,
      capChf: Number(body.capChf),
      galaxusLineId: body.galaxusLineId == null ? null : String(body.galaxusLineId),
      maxUnits: body.maxUnits == null ? null : Number(body.maxUnits),
      lossPct,
    };
  } else return NextResponse.json({ ok: false, error: "Action inconnue" }, { status: 400 });

  try {
    const result = await runOpsAction(input);
    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg.slice(0, 300) }, { status: 500 });
  }
}
