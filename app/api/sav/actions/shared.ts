import { NextResponse } from "next/server";
import { RETURN_REFUND_METHODS, SAV_ACTION_KINDS, type ReturnRefundMethod, type SavActionKind } from "@/lib/sav/actionRules";
import { SavActionError, type ActionInput } from "@/lib/sav/actions";

/** Body of a preview or an execution → the action asked, or null when it is not readable. */
export function readActionInput(body: Record<string, unknown>): ActionInput | null {
  const kind = String(body.kind ?? "") as SavActionKind;
  if (!SAV_ACTION_KINDS.includes(kind)) return null;
  const rawAmount = body.amount;
  const amount = rawAmount === null || rawAmount === undefined || rawAmount === "" ? null : Number(rawAmount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 100_000)) return null;
  const method = body.method === null || body.method === undefined || body.method === "" ? null : (String(body.method) as ReturnRefundMethod);
  if (method !== null && !RETURN_REFUND_METHODS.includes(method)) return null;
  return {
    orderName: String(body.order ?? ""),
    kind,
    lineId: body.lineId ? String(body.lineId).slice(0, 60) : null,
    amount,
    address: body.address && typeof body.address === "object" ? (body.address as Record<string, unknown>) : null,
    returnId: body.returnId ? String(body.returnId).slice(0, 80) : null,
    method,
  };
}

/** An unexpected failure: the sentence depends on whether anything could have been changed. */
export function actionFailure(err: unknown, stage: "preview" | "execute") {
  if (err instanceof SavActionError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
  console.error(`[sav] action ${stage}:`, (err as Error)?.message ?? err);
  const error = stage === "preview" ? "L'aperçu n'a pas pu être calculé (rien n'a été fait) : réessayer dans un instant." : "L'action n'a pas abouti : vérifier la commande dans Shopify avant de recommencer.";
  return NextResponse.json({ ok: false, error }, { status: 500 });
}
