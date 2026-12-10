import { NextResponse } from "next/server";
import {
  ShopifyReturnRequestError,
  getReturnableItemsForOrderAdmin,
} from "@/shopify/returns/createAndOpenReturn";
import { prisma } from "@/app/lib/prisma";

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
    const existingReturns = await prisma.marketplaceReturn.findMany({
      where: { platform: "shopify", externalOrderId: result.orderName },
      select: { externalReturnId: true, productTitle: true, localStatus: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    return NextResponse.json({ ok: true, ...result, existingReturns });
  } catch (error) {
    if (error instanceof ShopifyReturnRequestError) {
      return NextResponse.json({ ok: false, code: error.code, message: error.message }, { status: error.status });
    }
    console.error("[OPS][RETURNS][RETURNABLE]", error);
    return NextResponse.json({ ok: false, message: "Erreur serveur" }, { status: 500 });
  }
}
