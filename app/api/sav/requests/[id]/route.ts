import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { noteOwnerAnswer } from "@/lib/sav/gorgiasSync";
import { SavRequestError, changeSavRequest } from "@/lib/sav/requests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set(["approve", "refuse", "withdraw", "reopen"]);

/** Answer (owner only), withdraw or reopen one question. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const { id } = await ctx.params;
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "JSON invalide" }, { status: 400 });
  }
  const action = String(body.action ?? "");
  if (!ACTIONS.has(action)) return NextResponse.json({ ok: false, error: "Action inconnue." }, { status: 400 });
  if ((action === "approve" || action === "refuse") && role !== "admin") {
    return NextResponse.json({ ok: false, error: "Seul Théo répond à une demande d'accord." }, { status: 403 });
  }
  try {
    const item = await changeSavRequest(id, { action: action as "approve" | "refuse" | "withdraw" | "reopen", answer: body.answer ? String(body.answer) : null, by: role });
    // Asked from a Gorgias ticket: the answer goes back on it (note + reopened). The answer is saved either way.
    const gorgias = action === "approve" || action === "refuse" ? await noteOwnerAnswer(item) : null;
    if (gorgias) console.warn("[sav] answer not written on the Gorgias ticket:", gorgias);
    return NextResponse.json({ ok: true, item, ...(gorgias ? { gorgiasWarning: `Réponse enregistrée, mais pas écrite dans le ticket Gorgias : ${gorgias}` } : {}) });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] request change:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "Le changement n'a pas pu être enregistré." }, { status: 500 });
  }
}
