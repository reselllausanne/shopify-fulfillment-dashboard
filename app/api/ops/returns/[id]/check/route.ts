import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { SavCleanupError } from "@/shopify/returns/savCleanup";
import { getReturnCheck } from "@/shopify/returns/savCleanupLive";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// « Vérifier » : Shopify (return, refunds, store credit), La Poste, Gorgias, our journal and the warehouse, with a
// suggested decision. Read only; kept 10 minutes per return, `?fresh=1` reads again.
export async function GET(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const role = await getOpsRoleFromRequest(req);
  if (role !== "admin" && role !== "sav") {
    return NextResponse.json({ ok: false, message: "Réservé au SAV" }, { status: 403 });
  }
  try {
    const check = await getReturnCheck(id, { fresh: req.nextUrl.searchParams.get("fresh") === "1" });
    return NextResponse.json({ ok: true, check });
  } catch (error) {
    const status = error instanceof SavCleanupError ? error.status : 500;
    if (status === 500) console.error("[OPS][RETURNS][CHECK]", id, error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status });
  }
}
