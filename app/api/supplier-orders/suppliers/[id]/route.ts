import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseSupplierInput } from "@/lib/supplierOrders/input";
import { deleteSupplier, updateSupplier } from "@/lib/supplierOrders/orders";
import { SupplierOrderError } from "@/lib/supplierOrders/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Change a supplier (only the fields given); `active: false` hides it from new orders. */
export async function PATCH(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const input = parseSupplierInput(await readBody(req), true);
    if (!Object.keys(input).length) throw new SupplierOrderError("Rien à changer.");
    return ok({ supplier: await updateSupplier(prisma, id, input) });
  } catch (err) {
    return failure(err, "update-supplier");
  }
}

/** Only a supplier without any order (a typo); the others are deactivated. */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    await deleteSupplier(prisma, id);
    return ok();
  } catch (err) {
    return failure(err, "delete-supplier");
  }
}
