import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { loadSavDecisions } from "@/lib/sav/weekly";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What the SAV decided alone, for Théo (lib/sav/weekly.ts). GET ?jours=7. */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Page réservée à Théo." }, { status: role ? 403 : 401 });
  try {
    return NextResponse.json({ ok: true, ...(await loadSavDecisions(Number(req.nextUrl.searchParams.get("jours") ?? 7))) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[sav-decisions]", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La liste n'a pas pu être lue : réessayer dans un instant." }, { status: 500 });
  }
}
