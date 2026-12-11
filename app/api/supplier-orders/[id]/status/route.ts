import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { syncOrderToBook } from "@/lib/supplierOrders/book";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { oneLine } from "@/lib/supplierOrders/input";
import { getOrder, transitionOrder } from "@/lib/supplierOrders/orders";
import { SupplierOrderError } from "@/lib/supplierOrders/status";
import { isPoStatus } from "@/lib/supplierOrders/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The next step of a supplier order: `to` ORDERED | PAID | SHIPPED (`trackingNumber`, `carrier`) | RECEIVED |
 * CANCELLED (`reason`). Validated and written in one transaction (lib/supplierOrders/status.ts), then the order book
 * hears it; sending the order also tells the automatic StockX buyer to leave those lines alone. A person sends the
 * order to the supplier herself (WhatsApp): this route sends nothing to anyone.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const body = await readBody(req);
    const to = String(body.to ?? "").trim().toUpperCase();
    if (!isPoStatus(to)) throw new SupplierOrderError("Étape inconnue.");
    const moved = await transitionOrder(prisma, id, to, { reason: oneLine(body.reason, 500), trackingNumber: oneLine(body.trackingNumber, 80), carrier: oneLine(body.carrier, 80) }, gate.role);
    const book = await syncOrderToBook(prisma, id, gate.role, { holdBuyer: moved.to === "ORDERED" && moved.from !== "ORDERED" });
    return ok({ ...moved, order: await getOrder(prisma, id), book });
  } catch (err) {
    return failure(err, "status");
  }
}
