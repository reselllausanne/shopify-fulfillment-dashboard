import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseLineInput } from "@/lib/supplierOrders/input";
import { getOrder, removeLine, updateLine } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; lineId: string }> };

/** Change a line (draft: anything, `orderBookUnitId: null` detaches its customer pair; later: price, reference, note). */
export async function PATCH(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id, lineId } = await ctx.params;
    await updateLine(prisma, id, lineId, parseLineInput(await readBody(req), true), gate.role);
    return ok({ order: await getOrder(prisma, id) });
  } catch (err) {
    return failure(err, "update-line");
  }
}

/** Remove a line from a draft (an order already sent cancels its line instead). */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id, lineId } = await ctx.params;
    await removeLine(prisma, id, lineId);
    return ok({ order: await getOrder(prisma, id) });
  } catch (err) {
    return failure(err, "remove-line");
  }
}
