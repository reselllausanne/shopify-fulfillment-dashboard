import { NextResponse } from "next/server";
import {
  applyShopifyReturnStatusSync,
  planShopifyReturnStatusSync,
} from "@/shopify/returns/syncReturnStatuses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function summarize(plan: Awaited<ReturnType<typeof planShopifyReturnStatusSync>>) {
  return plan.map((r) => ({
    orderName: r.orderName,
    createdAt: r.createdAt,
    localStatus: r.localStatus,
    shopifyStatus: r.shopifyStatus,
    financialStatus: r.financialStatus,
    action: r.action,
  }));
}

// Preview only: what the Shopify status sync would change. Writes nothing.
export async function GET() {
  try {
    const plan = await planShopifyReturnStatusSync();
    return NextResponse.json({ ok: true, rows: summarize(plan) });
  } catch (error) {
    console.error("[OPS][RETURNS][SYNC][PLAN]", error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status: 500 });
  }
}

// Applies local status changes in our DB. Never writes to Shopify.
export async function POST() {
  try {
    const plan = await planShopifyReturnStatusSync();
    const result = await applyShopifyReturnStatusSync(plan);
    return NextResponse.json({ ok: true, ...result, rows: summarize(plan) });
  } catch (error) {
    console.error("[OPS][RETURNS][SYNC][APPLY]", error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status: 500 });
  }
}
