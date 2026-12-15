import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { forgetAubonneOpenOrders } from "@/lib/aubonne/opportunity";
import { answerShelfCheck } from "@/lib/aubonne/shelfStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fail = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status });

/**
 * « Pas dispo » on a sold pair that was on the Aubonne shelf: the auto buyer may buy it on StockX now.
 * (« Acheté à Aubonne » is /api/aubonne/bought: it links the purchase and holds the line.)
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin" && role !== "logistics") return fail(401, "Réservé à l'admin et à la logistique.");
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const lineId = String(body.lineId ?? "").trim();
  if (!lineId) return fail(400, "Ligne manquante.");
  if (body.answer !== "no") return fail(400, "Réponse inconnue.");
  const found = await answerShelfCheck(lineId, "no");
  if (!found) return fail(404, "Pas de contrôle ouvert pour cette ligne.");
  forgetAubonneOpenOrders();
  return NextResponse.json({ ok: true, message: "Pas dispo : l'acheteur StockX peut la prendre." });
}
