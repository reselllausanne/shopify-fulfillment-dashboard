import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, staffGate } from "@/lib/supplierOrders/http";
import { listRestockItems } from "@/lib/supplierOrders/restock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The articles our own warehouse stock holds or held, one row per size, to restock on a supplier order. */
export async function GET(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    return ok(await listRestockItems(prisma));
  } catch (err) {
    return failure(err, "restock");
  }
}
