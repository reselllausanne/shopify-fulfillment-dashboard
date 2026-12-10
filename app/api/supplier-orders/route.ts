import type { NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, ok, readBody, staffGate } from "@/lib/supplierOrders/http";
import { freeText, oneLine, parseIds, parseLines } from "@/lib/supplierOrders/input";
import { createOrder, listOrders } from "@/lib/supplierOrders/orders";
import { SupplierOrderError } from "@/lib/supplierOrders/status";
import { isPoStatus, type PoStatus } from "@/lib/supplierOrders/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Supplier orders, newest first (`?status=ORDERED,PAID`, `?supplierId=`), with the count per step. */
export async function GET(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const params = req.nextUrl.searchParams;
    const statuses = String(params.get("status") ?? "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(isPoStatus) as PoStatus[];
    const limit = Number(params.get("limit") ?? 200);
    const result = await listOrders(prisma, { statuses, supplierId: oneLine(params.get("supplierId"), 64), limit: Number.isFinite(limit) ? limit : 200 });
    return ok(result);
  } catch (err) {
    return failure(err, "list");
  }
}

/**
 * A new draft: `supplierId`, `unitIds` (pairs picked among « Commandes à acheter »), `lines` (typed by hand),
 * `notes`. Nothing is sent to the supplier: the draft page gives the WhatsApp message to paste.
 */
export async function POST(req: NextRequest) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const body = await readBody(req);
    const supplierId = oneLine(body.supplierId, 64);
    if (!supplierId) throw new SupplierOrderError("Choisir le fournisseur.");
    const created = await createOrder(prisma, { supplierId, notes: freeText(body.notes, 2000), lines: parseLines(body.lines), unitIds: parseIds(body.unitIds) }, gate.role);
    return ok(created, 201);
  } catch (err) {
    return failure(err, "create");
  }
}
