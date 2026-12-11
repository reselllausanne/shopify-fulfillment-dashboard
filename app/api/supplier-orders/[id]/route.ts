import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { syncOrderToBook } from "@/lib/supplierOrders/book";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseHeaderInput } from "@/lib/supplierOrders/input";
import { deleteDraft, getOrder, updateOrder } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** One supplier order with its lines, the customer pairs they buy, its history and the steps allowed from here. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    return ok({ order: await getOrder(prisma, id) });
  } catch (err) {
    return failure(err, "get");
  }
}

/** The order's own fields allowed at its step (supplier ref, carrier, tracking, expected date, shipping fee, notes…). */
export async function PATCH(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const { bookChanged } = await updateOrder(prisma, id, parseHeaderInput(await readBody(req)), gate.role);
    const book = bookChanged ? await syncOrderToBook(prisma, id, gate.role) : null;
    return ok({ order: await getOrder(prisma, id), book });
  } catch (err) {
    return failure(err, "update");
  }
}

/** Only a draft is deleted. */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    await deleteDraft(prisma, id);
    return ok();
  } catch (err) {
    return failure(err, "delete");
  }
}
