import { NextResponse } from "next/server";
import {
  ShopifyReturnRequestError,
  createAndOpenReturnFromFormData,
  type ReturnLabelMode,
} from "@/shopify/returns/createAndOpenReturn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LABEL_MODES: ReturnLabelMode[] = ["return_license", "standard_license", "none"];

// Ops console (SAV): open a Shopify return for chosen lines, with label and fee choices.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const orderNumber = String(body?.orderNumber ?? "").trim();
  const items = Array.isArray(body?.items) ? body.items : [];
  const labelMode = String(body?.labelMode ?? "return_license") as ReturnLabelMode;
  const feeRaw = body?.restockingFeePercent;
  const restockingFeePercent = feeRaw == null || feeRaw === "" ? undefined : Number(feeRaw);

  if (!orderNumber) {
    return NextResponse.json({ ok: false, message: "Numéro de commande manquant" }, { status: 400 });
  }
  if (!items.length) {
    return NextResponse.json({ ok: false, message: "Choisir au moins un article" }, { status: 400 });
  }
  if (!LABEL_MODES.includes(labelMode)) {
    return NextResponse.json({ ok: false, message: "Type d'étiquette inconnu" }, { status: 400 });
  }
  if (restockingFeePercent !== undefined && !(restockingFeePercent >= 0 && restockingFeePercent <= 100)) {
    return NextResponse.json({ ok: false, message: "Frais de retour entre 0 et 100 %" }, { status: 400 });
  }

  const reqUrl = new URL(request.url);
  const publicBaseUrl =
    String(process.env.RETURNS_PUBLIC_BASE_URL || "").trim() || `${reqUrl.protocol}//${reqUrl.host}`;

  try {
    const result = await createAndOpenReturnFromFormData(
      {
        orderNumber,
        reason: String(body?.reason ?? "OTHER").trim().toUpperCase() || "OTHER",
        details: String(body?.details ?? "").trim() || "Retour ouvert par le SAV.",
        items,
      },
      { publicBaseUrl, staffMode: true, labelMode, restockingFeePercent },
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ShopifyReturnRequestError) {
      return NextResponse.json(
        { ok: false, code: error.code, message: error.message, details: error.details ?? null },
        { status: error.status },
      );
    }
    console.error("[OPS][RETURNS][OPEN]", error);
    return NextResponse.json(
      { ok: false, message: error instanceof Error ? error.message : "Erreur serveur" },
      { status: 500 },
    );
  }
}
