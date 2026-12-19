import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { listGalaxusCreditDue } from "@/lib/sav/galaxusCreditDue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The Galaxus orders on which a credit note is still owed. Read-only. Auth: proxy.ts, then admin and sav only. */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  if (role !== "admin" && role !== "sav") return NextResponse.json({ ok: false, error: "Réservé au SAV et à Théo." }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await listGalaxusCreditDue({ fresh: req.nextUrl.searchParams.get("fresh") === "1" })) });
  } catch (err) {
    console.error("[sav] galaxus credit due:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La liste n'a pas pu être chargée : réessayer dans un instant." }, { status: 500 });
  }
}
