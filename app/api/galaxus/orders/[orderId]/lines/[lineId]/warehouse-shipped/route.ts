import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStxLinkStatusForOrder } from "@/galaxus/stx/purchaseUnits";
import { galaxusLineWarehouseStockHint } from "@/galaxus/warehouse/lineInventorySource";
import { shipWarehouseLinesWithDelr } from "@/galaxus/warehouse/shipLinesWithDelr";
import {
  buildPhysicalStockByGtinMap,
  resolvePhysicalStockForGtin,
} from "@/shopify/inventory/orderLinePhysicalStock";
import { upsertGalaxusLocalStockMatch } from "@/galaxus/orders/localStockMatch";
import { isGalaxusStxSupplierLine } from "@/galaxus/warehouse/lineInventorySource";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function resolveOrder(orderIdOrRef: string) {
  return (
    (await prisma.galaxusOrder.findUnique({
      where: { id: orderIdOrRef },
      include: { lines: true },
    })) ??
    (await prisma.galaxusOrder.findUnique({
      where: { galaxusOrderId: orderIdOrRef },
      include: { lines: true },
    }))
  );
}

/** True if line can be shipped: StockX-linked, or THE_/NER_ warehouse stock. */
async function isLineReadyToShip(
  order: { id: string; galaxusOrderId: string },
  line: {
    id: string;
    gtin: string | null;
    quantity?: number | null;
    supplierSku?: string | null;
    providerKey?: string | null;
  }
) {
  if (galaxusLineWarehouseStockHint(line)) return true;

  const qty = Math.max(1, Math.round(Number(line.quantity ?? 1)) || 1);
  const matches = await (prisma as any).galaxusStockxMatch.findMany({
    where: { galaxusOrderLineId: line.id },
    select: { unitIndex: true, stockxOrderNumber: true, matchType: true },
  });
  const linkedUnitIndexes = new Set<number>();
  for (const match of matches ?? []) {
    const hasRef =
      String(match?.stockxOrderNumber ?? "").trim().length > 0 ||
      String(match?.matchType ?? "").trim().toUpperCase() === "LOCAL_STOCK";
    if (!hasRef) continue;
    linkedUnitIndexes.add(Number(match?.unitIndex ?? 0));
  }
  // qty>1 requires every unitIndex linked — one match must not unlock ship.
  let allUnitsMatched = true;
  for (let unitIndex = 0; unitIndex < qty; unitIndex++) {
    if (!linkedUnitIndexes.has(unitIndex)) {
      allUnitsMatched = false;
      break;
    }
  }
  if (allUnitsMatched && linkedUnitIndexes.size > 0) return true;

  const gtin = String(line.gtin ?? "").trim();
  if (!gtin) return false;

  const stockMap = await buildPhysicalStockByGtinMap([gtin]).catch(() => new Map());
  const localStock = resolvePhysicalStockForGtin(gtin, stockMap);
  if ((localStock?.qty ?? 0) > 0) return true;

  const stx = await getStxLinkStatusForOrder(order.galaxusOrderId).catch(() => null);
  const bucket = stx?.buckets?.find((b: any) => String(b?.gtin ?? "") === gtin);
  if (bucket && Number(bucket.needed) > 0 && Number(bucket.linked) >= Number(bucket.needed)) return true;

  return false;
}

/**
 * Ship a single warehouse line: creates Shipment+ShipmentItem, Swiss Post label, DELR.
 * The line is marked shipped by DELR success only. Needs procurement link, not already marked.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ orderId: string; lineId: string }> }
) {
  try {
    const { orderId, lineId } = await params;
    const order = await resolveOrder(orderId);
    if (!order) {
      return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
    }
    const line = (order.lines ?? []).find((l: any) => l.id === lineId);
    if (!line) {
      return NextResponse.json({ ok: false, error: "Line not found" }, { status: 404 });
    }
    if ((line as any).warehouseMarkedShippedAt) {
      return NextResponse.json({ ok: false, error: "Already marked shipped" }, { status: 409 });
    }
    if ((line as any).closedAt) {
      return NextResponse.json({ ok: false, error: "Line closed (cancelled by Galaxus): nothing to ship" }, { status: 409 });
    }

    const ready = await isLineReadyToShip(order as any, line as any);
    if (!ready) {
      return NextResponse.json(
        { ok: false, error: "Line must be linked (StockX sync or manual match) before marking shipped" },
        { status: 400 }
      );
    }

    // Persist LOCAL_STOCK match when shipping from physical stock without a saved match.
    if (isGalaxusStxSupplierLine(line as any)) {
      const existingMatch = await (prisma as any).galaxusStockxMatch.findFirst({
        where: { galaxusOrderLineId: line.id },
        select: { id: true, stockxOrderNumber: true, matchType: true },
      });
      const hasRef = String(existingMatch?.stockxOrderNumber ?? "").trim().length > 0;
      if (!hasRef) {
        const gtin = String(line.gtin ?? "").trim();
        const stockMap = gtin
          ? await buildPhysicalStockByGtinMap([gtin]).catch(() => new Map())
          : new Map();
        const localStock = gtin ? resolvePhysicalStockForGtin(gtin, stockMap) : null;
        const localQty = Number(localStock?.qty ?? 0);
        if (Number.isFinite(localQty) && localQty > 0) {
          await upsertGalaxusLocalStockMatch({
            order: order as any,
            line: line as any,
            stockxAmount: 0,
            reason: "LOCAL_PHYSICAL_STOCK_ON_WAREHOUSE_SHIP",
          });
        }
      }
    }

    // Never set warehouseMarkedShippedAt here. Shipment + Swiss Post label + DELR run through the
    // shared pipeline; DELR upload success is what marks the line (and deducts THE_ catalog stock).
    const result = await shipWarehouseLinesWithDelr({
      orderDbId: order.id,
      lineIds: [lineId],
      actor: { type: "staff" },
    });

    return NextResponse.json(
      {
        ok: result.ok,
        status: result.status,
        error: result.ok ? undefined : result.message,
        shipmentId: result.shipmentId ?? null,
        trackingNumber: result.trackingNumber ?? null,
        labelUrl: result.labelUrl ?? null,
        delrStatus: result.delrStatus ?? null,
      },
      { status: result.httpStatus }
    );
  } catch (error: any) {
    console.error("[GALAXUS][LINE_WAREHOUSE_SHIPPED]", error);
    return NextResponse.json({ ok: false, error: error?.message ?? "Failed" }, { status: 500 });
  }
}
