import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { SavTaskError, decideSavTask } from "@/lib/sav/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The customer-service person closes a task with a decision in words (done), drops it (dismiss) or takes it back (reopen). */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "");
  if (action !== "done" && action !== "dismiss" && action !== "reopen") return NextResponse.json({ ok: false, error: "Geste inconnu." }, { status: 400 });
  try {
    const item = await decideSavTask(id, { action, decision: body.decision === undefined ? null : String(body.decision), by: role });
    return NextResponse.json({ ok: true, item });
  } catch (err) {
    if (err instanceof SavTaskError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] task:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La tâche n'a pas pu être mise à jour." }, { status: 500 });
  }
}
