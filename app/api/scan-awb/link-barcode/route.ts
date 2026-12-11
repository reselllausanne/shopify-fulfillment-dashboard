import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { BarcodeLinkError, linkBarcode } from "@/lib/barcodeAlias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** « C'est cette paire » at packing: remember that the scanned barcode names the pair of an open order line. Auth: proxy.ts. */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role || role === "sav") return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "JSON invalide" }, { status: 400 });
  try {
    const linked = await linkBarcode(prisma, {
      scanned: String(body.scanned ?? ""),
      orderGtin: String(body.orderGtin ?? ""),
      name: String(body.name ?? ""),
      sizeLabel: body.sizeLabel ? String(body.sizeLabel) : null,
    });
    console.log(`[barcode] ${role} linked ${linked.scanned} to ${linked.name} (${linked.sizeLabel ?? "?"})`);
    return NextResponse.json({ ok: true, ...linked });
  } catch (err) {
    if (err instanceof BarcodeLinkError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[barcode] link:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "Le code-barres n'a pas pu être enregistré." }, { status: 500 });
  }
}
