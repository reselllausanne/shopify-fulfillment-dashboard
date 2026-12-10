import { NextResponse } from "next/server";
import { GorgiasActionError, readGorgiasActionInput, type GorgiasActionInput } from "@/lib/sav/gorgiasActions";

/** The body of a preview or an execution → the action asked, or null when it is not readable. */
export function readBody(body: unknown): GorgiasActionInput | null {
  return body && typeof body === "object" && !Array.isArray(body) ? readGorgiasActionInput(body as Record<string, unknown>) : null;
}

/** A failure in words: the sentence depends on whether anything could have been sent. */
export function gorgiasFailure(err: unknown, stage: "preview" | "execute") {
  if (err instanceof GorgiasActionError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
  console.error(`[sav] gorgias ${stage}:`, (err as Error)?.message ?? err);
  const error =
    stage === "preview" ? "L'aperçu n'a pas pu être préparé (rien n'a été envoyé) : réessayer dans un instant." : "L'envoi n'a pas abouti : vérifier le ticket dans Gorgias avant de recommencer.";
  return NextResponse.json({ ok: false, error }, { status: 500 });
}
