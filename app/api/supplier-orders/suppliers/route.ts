import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { parseSupplierInput, type SupplierInput } from "@/lib/supplierOrders/input";
import { createSupplier, listSuppliers } from "@/lib/supplierOrders/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Suppliers we order from by hand (`?all=1`: the deactivated ones too). */
export async function GET(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const all = req.nextUrl.searchParams.get("all") === "1";
    return ok({ suppliers: await listSuppliers(prisma, { includeInactive: all }) });
  } catch (err) {
    return failure(err, "suppliers");
  }
}

export async function POST(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const input = parseSupplierInput(await readBody(req), false) as SupplierInput;
    return ok({ supplier: await createSupplier(prisma, input) }, 201);
  } catch (err) {
    return failure(err, "create-supplier");
  }
}
