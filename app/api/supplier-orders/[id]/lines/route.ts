import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseIds, parseLines } from "@/lib/supplierOrders/input";
import { addLines, getOrder } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** More lines on a draft: `unitIds` (pairs picked among « Commandes à acheter ») and/or `lines` typed by hand. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const body = await readBody(req);
    const result = await addLines(prisma, id, { lines: parseLines(body.lines), unitIds: parseIds(body.unitIds) }, gate.role);
    return ok({ ...result, order: await getOrder(prisma, id) });
  } catch (err) {
    return failure(err, "add-lines");
  }
}
