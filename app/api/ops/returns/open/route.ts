import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { customerPaysFrom } from "@/shopify/returns/exchangeOffer";
import {
  ShopifyReturnRequestError,
  createAndOpenReturnFromFormData,
  type ReturnLabelMode,
} from "@/shopify/returns/createAndOpenReturn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LABEL_MODES: ReturnLabelMode[] = ["return_license", "standard_license", "none"];

// Ops console (SAV): open a Shopify return for chosen lines, with label and fee choices.
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const orderNumber = String(body?.orderNumber ?? "").trim();
  const items = Array.isArray(body?.items) ? body.items : [];
  // What the customer wants back: card / original payment, store credit (+ bonus) or a size exchange. It sets the
  // default label (card: Post label he pays; credit and exchange: prepaid) and the mail he receives.
  const choiceRaw = String(body?.customerChoice ?? "").trim().toLowerCase();
  const customerChoice = choiceRaw === "store_credit" || choiceRaw === "exchange" || choiceRaw === "card" ? choiceRaw : null;
  const defaultLabel: ReturnLabelMode = customerChoice === "store_credit" || customerChoice === "exchange" ? "standard_license" : "return_license";
  const labelMode = String(body?.labelMode ?? defaultLabel) as ReturnLabelMode;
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

  // Exchange towards a dearer article: what the SAV asks of the customer, article by article (0 = offered).
  const customerPays: Record<string, number> = {};
  for (const item of customerChoice === "exchange" ? items : []) {
    const pays = customerPaysFrom(item?.customerPays);
    if (pays === undefined) return NextResponse.json({ ok: false, message: "Montant à payer par le client illisible" }, { status: 400 });
    if (pays !== null) customerPays[String(item?.fulfillmentLineItemId ?? "")] = pays;
  }
  const role = await getOpsRoleFromRequest(request);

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
        // Every article has its replacement: a real exchange, bought by itself once the return is checked.
        ...(customerChoice === "exchange" ? { intent: "exchange" } : {}),
        ...(customerChoice === "store_credit" ? { refundChoice: "store_credit" } : customerChoice === "card" ? { refundChoice: "original_payment" } : {}),
      },
      { publicBaseUrl, staffMode: true, labelMode, restockingFeePercent, storeCreditBonus: body?.storeCreditBonus !== false, ...(customerChoice === "exchange" ? { mailCase: "exchange" as const, exchangeTerms: { customerPays, buyByHand: body?.buyByHand === true, role: role ?? "sav" } } : {}) },
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ShopifyReturnRequestError) {
      // Said to the SAV in French: an EU delivery is never exchanged (customs again, no Post label from there).
      const message =
        error.code === "EU_EXCHANGE_UNAVAILABLE"
          ? "Commande livrée dans l'UE : pas d'échange. Ouvrir un retour remboursé, le client commande la taille voulue."
          : error.message;
      return NextResponse.json(
        { ok: false, code: error.code, message, details: error.details ?? null },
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
