import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { syncOrderToBook } from "@/lib/supplierOrders/book";
import { failure, ok, staffGate } from "@/lib/supplierOrders/http";
import { getOrder } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Write again into the order book what this supplier order says (after a write that failed). Writes only differences. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const book = await syncOrderToBook(prisma, id, gate.role);
    return ok({ order: await getOrder(prisma, id), book });
  } catch (err) {
    return failure(err, "sync");
  }
}
