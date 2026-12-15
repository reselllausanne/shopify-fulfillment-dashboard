import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { syncOrderToBook } from "@/lib/supplierOrders/book";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseIds } from "@/lib/supplierOrders/input";
import { getOrder, receiveLines } from "@/lib/supplierOrders/orders";
import { SupplierOrderError } from "@/lib/supplierOrders/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * « Marquer reçu (secours) »: the fallback when pairs arrived without being scanned at the warehouse reception (a
 * scanned pair closes its line by itself: lib/supplierOrders/autoReceive.ts). `lineIds` (absent: every line still
 * expected), `quantity` (one line bought for the shelves: how many of its pairs are here in all). The customer pairs
 * they bought become « arrivée » in the order book. No warehouse stock is created here: the pairs for the shelves are
 * entered through Réception et reprise, as before.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const body = await readBody(req);
    const quantity = body.quantity === undefined || body.quantity === null || body.quantity === "" ? null : Number(body.quantity);
    if (quantity !== null && !Number.isInteger(quantity)) throw new SupplierOrderError("Quantité reçue : un nombre entier.");
    const result = await receiveLines(prisma, id, { lineIds: parseIds(body.lineIds), quantity }, gate.role);
    const book = await syncOrderToBook(prisma, id, gate.role);
    return ok({ ...result, order: await getOrder(prisma, id), book });
  } catch (err) {
    return failure(err, "receive");
  }
}
