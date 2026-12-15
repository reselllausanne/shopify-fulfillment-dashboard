import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest, type OpsRole } from "@/app/lib/opsActor";
import {
  OpsReturnError,
  fetchOrderPayment,
  fetchSuggestedRefund,
  inspectShopifyReturn,
  refundShopifyReturn,
  refuseShopifyReturn,
  restockInspectedShopifyReturn,
  returnPairsFor,
  skipReturnIntake,
  type InspectionCondition,
  type RefundMethod,
} from "@/shopify/returns/opsReturnFlow";
import { returnFeeRuleFor } from "@/shopify/returns/restockingFee";
import { prisma } from "@/app/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const CONDITIONS: InspectionCondition[] = ["ok", "worn", "damaged", "wrong_item"];
const METHODS: RefundMethod[] = ["store_credit", "original"];
const ROLE_LABEL: Record<OpsRole, string> = { admin: "Admin", logistics: "Logistique", sav: "SAV" };

const CAN: Record<string, OpsRole[]> = {
  inspect: ["admin", "logistics"],
  restock: ["admin", "sav"],
  refund: ["admin", "sav"],
  refuse: ["admin", "sav"],
  pairs: ["admin", "logistics"],
  "intake-skip": ["admin", "logistics"],
};

// Payment summary of the order (what the customer paid, what is left to refund), and the return rule for its
// delivery country (card fee, store-credit bonus, EU in full) so the SAV sees it next to the amount.
export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  const row = await prisma.marketplaceReturn.findUnique({
    where: { id },
    select: { externalOrderId: true, externalReturnId: true, returnAmount: true, rawJson: true },
  });
  if (!row) return NextResponse.json({ ok: false, message: "Retour introuvable" }, { status: 404 });
  try {
    const [payment, suggested] = await Promise.all([fetchOrderPayment(row.externalOrderId), fetchSuggestedRefund(row)]);
    const rule = returnFeeRuleFor(payment?.countryCode ?? (row.rawJson as any)?.order?.countryCode ?? null);
    return NextResponse.json({ ok: true, payment, suggested, rule });
  } catch (error) {
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur" }, { status: 502 });
  }
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const action = String(body?.action ?? "");
  const role = await getOpsRoleFromRequest(req);
  if (!role || !CAN[action]?.includes(role)) {
    return NextResponse.json({ ok: false, message: "Action non autorisée pour ce compte" }, { status: 403 });
  }
  const by = ROLE_LABEL[role];
  try {
    if (action === "inspect") {
      const condition = String(body?.condition ?? "") as InspectionCondition;
      if (!CONDITIONS.includes(condition)) throw new OpsReturnError("État inconnu");
      return NextResponse.json(
        await inspectShopifyReturn({ id, condition, boxOk: Boolean(body?.boxOk), note: String(body?.note ?? ""), by }),
      );
    }
    if (action === "pairs") {
      return NextResponse.json(await returnPairsFor({ id }));
    }
    if (action === "intake-skip") {
      return NextResponse.json(await skipReturnIntake({ id, by }));
    }
    if (action === "restock") {
      return NextResponse.json(await restockInspectedShopifyReturn({ id, by }));
    }
    if (action === "refund") {
      const method = String(body?.method ?? "") as RefundMethod;
      if (!METHODS.includes(method)) throw new OpsReturnError("Méthode inconnue");
      return NextResponse.json(
        await refundShopifyReturn({ id, method, amount: Number(body?.amount), reason: String(body?.reason ?? ""), by }),
      );
    }
    return NextResponse.json(await refuseShopifyReturn({ id, reason: String(body?.reason ?? ""), by }));
  } catch (error) {
    if (error instanceof OpsReturnError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: error.status });
    }
    console.error("[OPS][RETURNS][ACTION]", action, id, error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status: 500 });
  }
}
