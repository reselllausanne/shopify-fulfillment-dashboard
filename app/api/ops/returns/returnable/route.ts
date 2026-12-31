import { NextResponse } from "next/server";
import {
  ShopifyReturnRequestError,
  getReturnableItemsForOrderAdmin,
} from "@/shopify/returns/createAndOpenReturn";
import { prisma } from "@/app/lib/prisma";
import { isUndeliverableReturn } from "@/lib/outboundTracking/rules";
import { settleResentParcels } from "@/lib/outboundTracking/resent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Ops console (SAV): returnable lines of a Shopify order, by order number only.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const orderNumber = String(body?.orderNumber ?? "").trim();
  if (!orderNumber) {
    return NextResponse.json({ ok: false, message: "Numéro de commande manquant" }, { status: 400 });
  }
  try {
    const result = await getReturnableItemsForOrderAdmin({ orderNumber });
    // A parcel of ours that came back and was sent again is not a return: its file is closed first (never blocks).
    await settleResentParcels({ orderName: result.orderName }).catch((err) => console.warn("[OPS][RETURNS][RETURNABLE] resend check:", (err as Error)?.message));
    const files = await prisma.marketplaceReturn.findMany({
      // A cancelled return, or a parcel sent again, no longer counts: nothing to warn about.
      where: { platform: "shopify", externalOrderId: result.orderName, localStatus: { notIn: ["canceled"] } },
      select: { externalReturnId: true, productTitle: true, localStatus: true, createdAt: true, rawJson: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    const existingReturns = files.map(({ rawJson, ...f }) => ({ ...f, undeliverable: isUndeliverableReturn({ externalReturnId: f.externalReturnId, rawJson }) }));
    return NextResponse.json({ ok: true, ...result, existingReturns });
  } catch (error) {
    if (error instanceof ShopifyReturnRequestError) {
      return NextResponse.json({ ok: false, code: error.code, message: error.message }, { status: error.status });
    }
    console.error("[OPS][RETURNS][RETURNABLE]", error);
    return NextResponse.json({ ok: false, message: "Erreur serveur" }, { status: 500 });
  }
}
