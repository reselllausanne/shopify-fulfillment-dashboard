import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { SAV_CLEANUP_LABEL, SavCleanupError, type InspectionCondition, type SavCleanupAction } from "@/shopify/returns/savCleanup";
import { savCleanupActions } from "@/shopify/returns/savCleanupLive";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// SAV actions to put a return flat. `confirm: false` = preview (what changes here and on Shopify), nothing written.
// `confirm: true` does it; Shopify only with `withShopify` and SAV_ACTIONS_ENABLED. Never a refund.
export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const role = await getOpsRoleFromRequest(req);
  if (role !== "admin" && role !== "sav") {
    return NextResponse.json({ ok: false, message: "Réservé au SAV" }, { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action ?? "") as SavCleanupAction;
  if (!SAV_CLEANUP_LABEL[action]) return NextResponse.json({ ok: false, message: "Action inconnue" }, { status: 400 });
  try {
    const result = await savCleanupActions.run({
      id,
      action,
      reason: String(body?.reason ?? ""),
      by: role === "admin" ? "Admin" : "SAV",
      withShopify: body?.withShopify === true,
      confirm: body?.confirm === true,
      opKey: typeof body?.opKey === "string" ? body.opKey.slice(0, 80) : null,
      condition: (body?.condition ?? null) as InspectionCondition | null,
      boxOk: body?.boxOk !== false,
    });
    return NextResponse.json(result);
  } catch (error) {
    const status = error instanceof SavCleanupError ? error.status : 500;
    if (status === 500) console.error("[OPS][RETURNS][SAV]", action, id, error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status });
  }
}
