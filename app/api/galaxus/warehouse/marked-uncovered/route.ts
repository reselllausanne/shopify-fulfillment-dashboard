import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Read-only ops check: warehouse lines marked shipped with NO UPLOADED-DELR ShipmentItem cover.
 * Uses ShipmentItem.orderId (composite shipments have Shipment.orderId NULL).
 */
export async function GET() {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(`
      SELECT o."galaxusOrderId", l."lineNumber", l."supplierPid", l.quantity, l."warehouseMarkedShippedAt"
      FROM "GalaxusOrderLine" l
      JOIN "GalaxusOrder" o ON o.id = l."orderId"
      WHERE l."warehouseMarkedShippedAt" IS NOT NULL
        AND o."cancelledAt" IS NULL
        AND COALESCE(o."deliveryType",'') <> 'direct_delivery'
        AND NOT EXISTS (
          SELECT 1 FROM "ShipmentItem" si
          JOIN "Shipment" s ON s.id = si."shipmentId"
          WHERE si."orderId" = o.id AND si."supplierPid" = l."supplierPid"
            AND (s."delrStatus" = 'UPLOADED' OR s."delrSentAt" IS NOT NULL)
        )
      ORDER BY l."warehouseMarkedShippedAt" DESC
      LIMIT 500`);
    return NextResponse.json({ ok: true, count: rows.length, lines: rows });
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: error?.message ?? "Failed" }, { status: 500 });
  }
}
