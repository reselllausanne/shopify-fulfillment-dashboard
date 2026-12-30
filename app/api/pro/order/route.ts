import { NextResponse } from "next/server";
import { createProDraft, isProKey, parseProOrder, ProOrderError } from "@/lib/pro/portal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isProKey(request.headers.get("x-pro-key"))) return NextResponse.json({ error: "Lien invalide." }, { status: 401 });
  try {
    const name = await createProDraft(parseProOrder(await request.json().catch(() => ({}))));
    return NextResponse.json({ name });
  } catch (error) {
    if (error instanceof ProOrderError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("[PRO][ORDER]", error);
    return NextResponse.json({ error: "Envoi impossible pour le moment. Votre panier est conservé, réessayez plus tard." }, { status: 502 });
  }
}
