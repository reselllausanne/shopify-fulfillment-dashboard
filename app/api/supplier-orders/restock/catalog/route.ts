import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, staffGate } from "@/lib/supplierOrders/http";
import { searchRestockCatalog } from "@/lib/supplierOrders/restockCatalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Sizes of a model from the site and the StockX catalogue, held or not, to restock on a supplier order. ?q= | ?gtin= | ?style= */
export async function GET(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const p = req.nextUrl.searchParams;
    return ok(await searchRestockCatalog(prisma, { q: p.get("q"), gtin: p.get("gtin"), style: p.get("style") }));
  } catch (err) {
    return failure(err, "restock catalog");
  }
}
