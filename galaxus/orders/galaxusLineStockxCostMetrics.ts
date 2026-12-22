import { prisma } from "@/app/lib/prisma";
import { getStxLinkStatusForOrder } from "@/galaxus/stx/purchaseUnits";
import { completeLineCostWithBulk, galaxusLineBulkUnitCostChf } from "@/inventory/bulkUnitCost";
import { attachProcurementToLines } from "@/galaxus/orders/lineProcurement";

/**
 * Same StockX COGS resolution as Galaxus order API / warehouse UI (`attachProcurementToLines`),
 * batched for margin metrics. Units without a recorded cost take the bulk unit cost when we have one.
 */
export async function galaxusLineStockxCostChfByLineId(
  lines: Array<{
    id: string;
    orderId: string;
    order?: { galaxusOrderId?: string | null; [key: string]: unknown } | null;
    [key: string]: unknown;
  }>
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!lines.length) return out;

  const lineIds = lines.map((l) => l.id);
  const prismaAny = prisma as any;
  const matches = await prismaAny.galaxusStockxMatch.findMany({
    where: { galaxusOrderLineId: { in: lineIds } },
    orderBy: { updatedAt: "desc" },
  });

  const refs = [
    ...new Set(lines.map((l) => String(l.order?.galaxusOrderId ?? "").trim()).filter(Boolean)),
  ] as string[];

  const stxUnits =
    refs.length > 0
      ? await prismaAny.stxPurchaseUnit.findMany({
          where: { galaxusOrderId: { in: refs } },
          orderBy: { updatedAt: "desc" },
          select: {
            galaxusOrderId: true,
            gtin: true,
            supplierVariantId: true,
            stockxOrderId: true,
            stockxOrderNumber: true,
            stockxSettledAmount: true,
            stockxSettledCurrency: true,
            awb: true,
            cancelledAt: true,
          },
        })
      : [];

  const unitsByRef = new Map<string, any[]>();
  for (const u of stxUnits) {
    const r = String(u.galaxusOrderId ?? "").trim();
    if (!r) continue;
    const arr = unitsByRef.get(r) ?? [];
    arr.push(u);
    unitsByRef.set(r, arr);
  }

  const stxByRef = new Map<string, Awaited<ReturnType<typeof getStxLinkStatusForOrder>> | null>();
  await Promise.all(
    refs.map((ref) =>
      getStxLinkStatusForOrder(ref)
        .then((s) => {
          stxByRef.set(ref, s);
        })
        .catch(() => {
          stxByRef.set(ref, null);
        })
    )
  );

  const orderDbIds = [...new Set(lines.map((l) => String(l.orderId)).filter(Boolean))];
  const externalBuys =
    orderDbIds.length > 0
      ? await prismaAny.galaxusExternalBuy
          .findMany({
            where: { galaxusOrderId: { in: orderDbIds }, cancelledAt: null },
            orderBy: [{ galaxusOrderLineId: "asc" }, { unitIndex: "asc" }],
          })
          .catch(() => [])
      : [];
  const buysByOrderId = new Map<string, any[]>();
  for (const b of externalBuys as any[]) {
    const oid = String(b.galaxusOrderId ?? "").trim();
    if (!oid) continue;
    const arr = buysByOrderId.get(oid) ?? [];
    arr.push(b);
    buysByOrderId.set(oid, arr);
  }

  // Callers select different columns: read what the bulk cost needs here.
  const facts: any[] = await prismaAny.galaxusOrderLine.findMany({
    where: { id: { in: lineIds } },
    select: {
      id: true,
      productName: true,
      description: true,
      gtin: true,
      order: { select: { orderDate: true, deliveryType: true } },
    },
  });
  const factsById = new Map<string, any>(facts.map((f) => [String(f.id), f]));

  const linesByOrderId = new Map<string, typeof lines>();
  for (const line of lines) {
    const oid = String(line.orderId);
    const arr = linesByOrderId.get(oid) ?? [];
    arr.push(line);
    linesByOrderId.set(oid, arr);
  }

  for (const [orderDbId, olines] of linesByOrderId) {
    const ref = String(olines[0]?.order?.galaxusOrderId ?? "").trim();
    if (!ref) continue;
    const st = stxByRef.get(ref) ?? null;
    const units = unitsByRef.get(ref) ?? [];
    const lidSet = new Set(olines.map((l) => l.id));
    const omatches = (matches as any[]).filter((m) => lidSet.has(String(m.galaxusOrderLineId ?? "")));
    const obuy = buysByOrderId.get(orderDbId) ?? [];
    const enriched = attachProcurementToLines(olines as any[], st, omatches, units, obuy);
    for (const row of enriched) {
      const fact = factsById.get(String(row.id));
      const bulkUnitCostChf = fact ? galaxusLineBulkUnitCostChf({ ...row, ...fact }, fact.order) : null;
      const c = completeLineCostWithBulk({
        recordedCostChf: row.procurement?.stockxCostChf ?? null,
        units: row.procurement?.units ?? [],
        bulkUnitCostChf,
      });
      if (c != null && Number.isFinite(Number(c)) && Number(c) > 0) {
        out.set(String(row.id), Number(c));
      }
    }
  }

  return out;
}
