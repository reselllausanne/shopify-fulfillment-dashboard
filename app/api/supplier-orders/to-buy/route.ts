import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, staffGate } from "@/lib/supplierOrders/http";
import { listToBuy } from "@/lib/supplierOrders/toBuy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The customer pairs nobody has bought yet (order book), by model and size, with the supplier order each is on. */
export async function GET(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    return ok(await listToBuy(prisma));
  } catch (err) {
    return failure(err, "to-buy");
  }
}
