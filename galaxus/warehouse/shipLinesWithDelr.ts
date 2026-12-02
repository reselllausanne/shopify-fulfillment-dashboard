/**
 * Single entry point to ship warehouse_delivery lines OUTSIDE the /scan packing session.
 *
 * Rule: `GalaxusOrderLine.warehouseMarkedShippedAt` is only ever set by a successful DELR upload
 * (`uploadDelrForShipment`). Nobody sets the flag directly. Every ship request therefore creates a
 * real Shipment + ShipmentItem(orderId, supplierPid) via `createCompositeWarehouseShipment`, then
 * pushes DELR. If DELR fails the Shipment stays `delrStatus` PENDING/ERROR (visible, retried by the
 * `delr-retry` ops job) and the line stays OPEN.
 */
import { prisma } from "@/app/lib/prisma";
import { createCompositeWarehouseShipment } from "@/galaxus/warehouse/shipments";
import {
  applySuccessfulSwissPostLabelToShipment,
  requestSwissPostLabelForOrderWithTrackingHint,
} from "@/galaxus/directDelivery/swissPostLabelFlow";
import { uploadDelrForShipment } from "@/galaxus/warehouse/delr";

export type ShipLinesActor =
  | { type: "staff" }
  | { type: "partner"; partnerId: string; partnerKey: string };

export type ShipLinesInput = {
  /** DB id (GalaxusOrder.id) of the order that owns the lines. */
  orderDbId: string;
  lineIds: string[];
  /**
   * staff   → buy Swiss Post label (same as scan finalize) then DELR.
   * partner → partner ships with own carrier: tracking + carrier required, no label bought.
   */
  actor: ShipLinesActor;
  trackingNumber?: string | null;
  carrierFinal?: string | null;
};

export type ShipLinesResult = {
  ok: boolean;
  /** uploaded = DELR on Galaxus, line(s) marked. pending/error = shipment exists, DELR will retry. */
  status: "uploaded" | "pending" | "error";
  httpStatus: number;
  message?: string;
  shipmentId?: string;
  trackingNumber?: string | null;
  labelUrl?: string | null;
  delrStatus?: string | null;
  lineIds: string[];
};

type ItemRow = {
  orderId: string | null;
  supplierPid: string;
  gtin14: string;
  quantity: number;
  shipment: { delrSentAt: Date | null; delrStatus: string | null } | null;
};

/** Units of a line already covered by a DELR that reached Galaxus. */
export function uploadedQtyForLine(
  line: { supplierPid: string | null; gtin: string | null },
  orderDbId: string,
  items: ItemRow[]
): number {
  const pid = String(line.supplierPid ?? "").trim();
  const gtin = String(line.gtin ?? "").trim();
  return items
    .filter(
      (it) =>
        String(it.orderId ?? "") === orderDbId &&
        String(it.supplierPid ?? "").trim() === pid &&
        String(it.gtin14 ?? "").trim() === gtin &&
        (Boolean(it.shipment?.delrSentAt) || String(it.shipment?.delrStatus ?? "").toUpperCase() === "UPLOADED")
    )
    .reduce((acc, it) => acc + Math.max(0, Number(it.quantity ?? 0)), 0);
}

/** Remaining units to ship per line (quantity - already UPLOADED). Drops fully covered lines. */
export function planShipItems(
  lines: Array<{ id: string; quantity: number; supplierPid: string | null; gtin: string | null }>,
  orderDbId: string,
  items: ItemRow[]
): Array<{ lineId: string; sourceOrderId: string; quantity: number }> {
  const out: Array<{ lineId: string; sourceOrderId: string; quantity: number }> = [];
  for (const line of lines) {
    const remaining = Math.max(0, Number(line.quantity ?? 0) - uploadedQtyForLine(line, orderDbId, items));
    if (remaining > 0) out.push({ lineId: line.id, sourceOrderId: orderDbId, quantity: remaining });
  }
  return out;
}

function fail(httpStatus: number, message: string, lineIds: string[], extra: Partial<ShipLinesResult> = {}): ShipLinesResult {
  return { ok: false, status: "error", httpStatus, message, lineIds, ...extra };
}

export async function shipWarehouseLinesWithDelr(input: ShipLinesInput): Promise<ShipLinesResult> {
  const prismaAny = prisma as any;
  const lineIds = Array.from(new Set(input.lineIds.map((id) => String(id).trim()).filter(Boolean)));
  if (lineIds.length === 0) return fail(400, "No lines to ship", []);

  const order = await prismaAny.galaxusOrder.findUnique({
    where: { id: input.orderDbId },
    include: { lines: true },
  });
  if (!order) return fail(404, "Order not found", lineIds);
  if (String(order.deliveryType ?? "").toLowerCase() === "direct_delivery") {
    return fail(400, "Direct delivery orders ship via the Swiss Post direct flow", lineIds);
  }
  if (order.cancelledAt) return fail(409, "Order is cancelled", lineIds);

  const lines = (order.lines ?? []).filter((l: any) => lineIds.includes(String(l.id)));
  if (lines.length !== lineIds.length) return fail(404, "Line not found", lineIds);

  const existingItems = (await prismaAny.shipmentItem.findMany({
    where: { orderId: order.id },
    select: {
      orderId: true,
      supplierPid: true,
      gtin14: true,
      quantity: true,
      shipment: { select: { delrSentAt: true, delrStatus: true } },
    },
  })) as ItemRow[];

  const items = planShipItems(lines, order.id, existingItems);
  if (items.length === 0) {
    return fail(409, "Already covered by an uploaded DELR", lineIds);
  }

  const isPartner = input.actor.type === "partner";
  const tracking = String(input.trackingNumber ?? "").trim();
  const carrier = String(input.carrierFinal ?? "").trim();
  if (isPartner && (!tracking || !carrier)) {
    return fail(400, "trackingNumber and carrierFinal are required (DELR needs tracking)", lineIds);
  }

  const composite = await createCompositeWarehouseShipment({
    anchorOrderId: order.id,
    items,
    confirmReplace: true,
    // No scan station for these paths; the shipment itself records requiresUnitScans=false.
    skipUnitScans: true,
    shippedAt: isPartner ? new Date() : null,
    trackingNumbers: isPartner ? [tracking] : undefined,
    carrierRaw: isPartner ? carrier : undefined,
    carrierFinal: isPartner ? carrier : null,
  });
  if (composite.status === "error") {
    return fail(409, composite.message ?? "Composite shipment failed", lineIds);
  }
  const shipment = composite.shipments[0] as any;
  if (!shipment?.id) return fail(500, "Shipment not created", lineIds);
  const shipmentId = String(shipment.id);

  try {
    if (!isPartner) {
      const full = await prismaAny.shipment.findUnique({ where: { id: shipmentId }, include: { order: true } });
      if (!full?.order) return fail(500, "Shipment lookup failed after create", lineIds, { shipmentId });
      const hint =
        String(full.trackingNumber ?? "").trim() ||
        String(full.order.galaxusOrderId ?? "").trim() ||
        `GALAXUS-${full.id}`;
      const swiss = await requestSwissPostLabelForOrderWithTrackingHint(full.order, hint);
      if (!swiss.ok) {
        await markDelrError(shipmentId, "Swiss Post label generation failed");
        return fail(502, "Swiss Post label generation failed (shipment kept, DELR PENDING/ERROR)", lineIds, { shipmentId });
      }
      const applied = await applySuccessfulSwissPostLabelToShipment(shipmentId, swiss.data, {
        waitForEdi: true,
        delrActor: { type: "staff" },
      });
      return resultFromDelr(shipmentId, lineIds, applied.delr?.status, applied.delr?.message, {
        trackingNumber: applied.trackingNumber ?? null,
        labelUrl: applied.url ?? null,
      });
    }

    const delr = await uploadDelrForShipment(shipmentId, { actor: input.actor });
    if ((delr as any)?.status === "error") {
      await markDelrError(shipmentId, String((delr as any)?.message ?? "DELR upload failed"));
    }
    return resultFromDelr(shipmentId, lineIds, (delr as any)?.status, (delr as any)?.message, {
      trackingNumber: tracking,
    });
  } catch (error: any) {
    const message = error?.message ?? "DELR upload failed";
    await markDelrError(shipmentId, message);
    return fail(502, `${message} (shipment kept, DELR ERROR, will retry)`, lineIds, { shipmentId });
  }
}

async function markDelrError(shipmentId: string, message: string) {
  await (prisma as any).shipment
    .updateMany({ where: { id: shipmentId, delrSentAt: null }, data: { delrStatus: "ERROR", delrError: message } })
    .catch(() => undefined);
}

function resultFromDelr(
  shipmentId: string,
  lineIds: string[],
  delrStatus: string | undefined,
  message: string | undefined,
  extra: Partial<ShipLinesResult>
): ShipLinesResult {
  const s = String(delrStatus ?? "").toLowerCase();
  if (s === "uploaded" || s === "skipped") {
    return { ok: true, status: "uploaded", httpStatus: 200, shipmentId, lineIds, delrStatus: s, ...extra };
  }
  if (s === "error") {
    return {
      ok: false,
      status: "error",
      httpStatus: 502,
      message: `DELR not sent: ${message ?? "unknown"}. Shipment kept, line stays open, retry runs automatically.`,
      shipmentId,
      lineIds,
      delrStatus: s,
      ...extra,
    };
  }
  return {
    ok: false,
    status: "pending",
    httpStatus: 202,
    message: "DELR queued, line stays open until Galaxus upload succeeds.",
    shipmentId,
    lineIds,
    delrStatus: s || "pending",
    ...extra,
  };
}
