import { NextResponse, type NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { ShopifyReturnRequestError } from "@/shopify/returns/createAndOpenReturn";
import {
  acceptRequestedShopifyReturn,
  declineRequestedShopifyReturn,
  listRequestedShopifyReturns,
  type ReturnDeclineReason,
} from "@/shopify/returns/requestedReturns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DECLINE_REASONS: ReturnDeclineReason[] = ["RETURN_PERIOD_ENDED", "FINAL_SALE", "OTHER"];

async function allowed(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  return role === "admin" || role === "sav";
}

function fail(error: unknown) {
  if (error instanceof ShopifyReturnRequestError) {
    return NextResponse.json({ ok: false, code: error.code, message: error.message }, { status: error.status });
  }
  return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status: 500 });
}

/** Customer return requests on Shopify waiting for a person (status REQUESTED, not yet in our returns). */
export async function GET(req: NextRequest) {
  if (!(await allowed(req))) return NextResponse.json({ ok: false, message: "Réservé au SAV" }, { status: 403 });
  try {
    const { returns } = await listRequestedShopifyReturns({ limit: 25 });
    return NextResponse.json({ ok: true, rows: returns });
  } catch (error) {
    console.error("[OPS][RETURNS][REQUESTS][LIST]", error);
    return fail(error);
  }
}

/**
 * One decision by a person. accept: approve on Shopify, return opened here. Card refund on a voluntary return: the
 * Post return label, the customer pays at the counter; store credit, defect or wrong item: our prepaid label. The
 * customer gets our mail for his case (lib/sav/returnMail.ts). `labelMode` overrides the default label. An order
 * delivered in the EU never gets a label: the mail gives our return address.
 * decline: Shopify refuses the request and e-mails the customer the note. An EU withdrawal (delivered in the EU,
 * the customer's own will) is a legal right: it is only refused when the 14 days after delivery are over.
 */
export async function POST(req: NextRequest) {
  if (!(await allowed(req))) return NextResponse.json({ ok: false, message: "Réservé au SAV" }, { status: 403 });
  try {
    const body = await req.json().catch(() => ({}));
    const returnId = String(body?.returnId ?? "").trim();
    const action = String(body?.action ?? "");
    if (!returnId) return NextResponse.json({ ok: false, message: "Retour manquant" }, { status: 400 });
    if (action === "accept") {
      const publicBaseUrl =
        String(process.env.RETURNS_PUBLIC_BASE_URL || "").trim() || String(new URL(req.url).origin || "").trim();
      const labelMode = ["none", "return_license", "standard_license"].includes(body?.labelMode) ? (body.labelMode as "none" | "return_license" | "standard_license") : undefined;
      const r = await acceptRequestedShopifyReturn(returnId, { publicBaseUrl, labelMode });
      return NextResponse.json({ ok: true, name: r.name, tracking: r.returnTrackingNumber ?? null, labelMode: r.labelMode ?? null });
    }
    if (action === "decline") {
      const reason = DECLINE_REASONS.includes(body?.reason) ? (body.reason as ReturnDeclineReason) : "OTHER";
      const r = await declineRequestedShopifyReturn(returnId, { reason, note: body?.note, notifyCustomer: true });
      return NextResponse.json({ ok: true, name: r.name, status: r.status });
    }
    return NextResponse.json({ ok: false, message: "Action inconnue" }, { status: 400 });
  } catch (error) {
    console.error("[OPS][RETURNS][REQUESTS][ACT]", error);
    return fail(error);
  }
}
