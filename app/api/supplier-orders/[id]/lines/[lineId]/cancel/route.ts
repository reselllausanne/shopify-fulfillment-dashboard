import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { syncOrderToBook } from "@/lib/supplierOrders/book";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { oneLine } from "@/lib/supplierOrders/input";
import { cancelLine, getOrder } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One line of an order already sent will not come (`reason`): its customer pair goes back to « à acheter ». */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; lineId: string }> }) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id, lineId } = await ctx.params;
    const body = await readBody(req);
    const result = await cancelLine(prisma, id, lineId, oneLine(body.reason, 300), gate.role);
    const book = await syncOrderToBook(prisma, id, gate.role);
    return ok({ ...result, order: await getOrder(prisma, id), book });
  } catch (err) {
    return failure(err, "cancel-line");
  }
}
