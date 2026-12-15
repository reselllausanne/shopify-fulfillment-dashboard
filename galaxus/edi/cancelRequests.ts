import { prisma } from "@/app/lib/prisma";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/refundRelease";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { sameGtinKey } from "@/galaxus/orders/gtinKey";
import { decideCancelRequest, parseCancelRequestFromXml, type CancelDecision, type CancelLineFacts, type CancelRequest } from "./cancelRequest";
import { sendOutgoingEdi } from "./service";

/**
 * Galaxus cancel requests (CANP) are answered here: the decision is in cancelRequest.ts, this file reads the
 * facts, uploads the CANR and writes what was accepted on our side (line closed, order cancelled when nothing
 * is left), so the order book and the buyer see it at once.
 *
 * A request is pending while its order has no CANCEL_RESPONSE event newer than the CANCEL_REQUEST event.
 */

export const CANCEL_REQUEST_EVENT = "CANCEL_REQUEST";
export const CANCEL_RESPONSE_EVENT = "CANCEL_RESPONSE";

export type PendingCancelRequest = {
  eventId: string;
  orderId: string;
  galaxusOrderId: string;
  orderNumber: string | null;
  receivedAt: Date;
  request: CancelRequest;
};

function requestOf(payload: unknown, orderRef: string): CancelRequest | null {
  const p = (payload ?? {}) as { request?: CancelRequest; raw?: string; orderRef?: string };
  if (p.request?.items) return p.request;
  if (p.raw) {
    try {
      return parseCancelRequestFromXml(p.raw, p.orderRef ?? orderRef);
    } catch {
      return null;
    }
  }
  return null;
}

export async function pendingCancelRequests(limit = 20): Promise<PendingCancelRequest[]> {
  const events = await prisma.orderStatusEvent.findMany({
    where: { type: { in: [CANCEL_REQUEST_EVENT, CANCEL_RESPONSE_EVENT] } },
    orderBy: { createdAt: "asc" },
    select: { id: true, orderId: true, type: true, payloadJson: true, createdAt: true },
  });
  // Per order: the latest request, and whether a response came after it.
  const latest = new Map<string, { id: string; createdAt: Date; payloadJson: unknown; answered: boolean }>();
  for (const e of events) {
    if (e.type === CANCEL_REQUEST_EVENT) latest.set(e.orderId, { id: e.id, createdAt: e.createdAt, payloadJson: e.payloadJson, answered: false });
    else {
      const cur = latest.get(e.orderId);
      if (cur && e.createdAt >= cur.createdAt) cur.answered = true;
    }
  }
  const pendingIds = [...latest.entries()].filter(([, v]) => !v.answered).map(([orderId]) => orderId);
  if (!pendingIds.length) return [];
  const orders = await prisma.galaxusOrder.findMany({
    where: { id: { in: pendingIds }, archivedAt: null },
    select: { id: true, galaxusOrderId: true, orderNumber: true },
  });
  const out: PendingCancelRequest[] = [];
  for (const o of orders) {
    const ev = latest.get(o.id)!;
    const request = requestOf(ev.payloadJson, o.galaxusOrderId);
    if (!request) continue;
    out.push({ eventId: ev.id, orderId: o.id, galaxusOrderId: o.galaxusOrderId, orderNumber: o.orderNumber, receivedAt: ev.createdAt, request });
  }
  out.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  return out.slice(0, limit);
}

/** What each line of the order has: live supplier purchases and shipped units. */
export async function lineFactsForOrder(orderId: string): Promise<CancelLineFacts[]> {
  const [lines, shipmentItems] = await Promise.all([
    prisma.galaxusOrderLine.findMany({
      where: { orderId },
      select: {
        id: true,
        lineNumber: true,
        supplierPid: true,
        providerKey: true,
        gtin: true,
        quantity: true,
        closedAt: true,
        warehouseMarkedShippedAt: true,
        stockxMatches: { select: { stockxStatus: true } },
        externalBuys: { where: { cancelledAt: null }, select: { id: true } },
      },
    }),
    prisma.shipmentItem.findMany({ where: { orderId }, select: { gtin14: true, quantity: true } }),
  ]);
  return lines.map((l) => {
    const shippedByGtin = l.gtin ? shipmentItems.filter((s) => sameGtinKey(s.gtin14, l.gtin as string)).reduce((n, s) => n + s.quantity, 0) : 0;
    const shippedUnits = l.warehouseMarkedShippedAt ? l.quantity : Math.min(l.quantity, shippedByGtin);
    const boughtUnits = l.stockxMatches.filter((m) => !isTerminalStockxBuyStatus(m.stockxStatus)).length + l.externalBuys.length;
    return {
      id: l.id,
      lineNumber: l.lineNumber,
      supplierPid: l.supplierPid,
      providerKey: l.providerKey,
      gtin: l.gtin,
      quantity: l.quantity,
      closedAt: l.closedAt,
      boughtUnits,
      shippedUnits,
    };
  });
}

/** Writes an accepted cancellation on our side: the line closes; the order is cancelled once nothing is left. */
export async function applyAcceptedDecisions(orderId: string, decisions: CancelDecision[], now: Date, reason: string): Promise<{ linesClosed: number; linesReduced: number; orderCancelled: boolean }> {
  let linesClosed = 0;
  let linesReduced = 0;
  for (const d of decisions) {
    if (!d.accepted || !d.lineId) continue;
    if (d.action === "close_line") {
      const r = await prisma.galaxusOrderLine.updateMany({ where: { id: d.lineId, closedAt: null }, data: { closedAt: now, closedReason: reason } });
      linesClosed += r.count;
    } else if (d.action === "reduce_line") {
      const line = await prisma.galaxusOrderLine.findUnique({ where: { id: d.lineId }, select: { quantity: true, unitNetPrice: true } });
      if (line && d.quantity > 0 && d.quantity < line.quantity) {
        const quantity = line.quantity - d.quantity;
        await prisma.galaxusOrderLine.update({
          where: { id: d.lineId },
          data: { quantity, lineNetAmount: Number(line.unitNetPrice) * quantity },
        });
        linesReduced += 1;
      }
    }
  }
  const left = await prisma.galaxusOrderLine.findMany({
    where: { orderId },
    select: { closedAt: true, warehouseMarkedShippedAt: true },
  });
  const shipped = await prisma.shipmentItem.count({ where: { orderId } });
  const everythingClosed = left.length > 0 && left.every((l) => l.closedAt) && shipped === 0 && !left.some((l) => l.warehouseMarkedShippedAt);
  let orderCancelled = false;
  if (everythingClosed) {
    const r = await prisma.galaxusOrder.updateMany({ where: { id: orderId, cancelledAt: null }, data: { cancelledAt: now, cancelReason: reason } });
    orderCancelled = r.count > 0;
  }
  return { linesClosed, linesReduced, orderCancelled };
}

export type CancelAnswer = {
  galaxusOrderId: string;
  orderNumber: string | null;
  decisions: CancelDecision[];
  filename: string | null;
  status: "uploaded" | "dry_run" | "error";
  message?: string;
  linesClosed: number;
  orderCancelled: boolean;
};

const day = (d: Date) => d.toISOString().slice(0, 10);

export async function answerPendingCancelRequests(opts: { dryRun?: boolean; limit?: number; now?: Date } = {}): Promise<CancelAnswer[]> {
  const now = opts.now ?? new Date();
  const pending = await pendingCancelRequests(opts.limit ?? 20);
  const out: CancelAnswer[] = [];
  for (const p of pending) {
    const facts = await lineFactsForOrder(p.orderId);
    const decisions = decideCancelRequest(p.request, facts);
    const base = { galaxusOrderId: p.galaxusOrderId, orderNumber: p.orderNumber, decisions, linesClosed: 0, orderCancelled: false };
    if (opts.dryRun) {
      out.push({ ...base, filename: null, status: "dry_run" });
      continue;
    }
    try {
      const results = await sendOutgoingEdi({
        orderId: p.orderId,
        types: ["CANR"],
        cancelDecisions: decisions.map((d) => ({
          supplierPid: d.item.supplierPid,
          gtin: d.item.gtin,
          buyerPid: d.item.buyerPid,
          quantity: d.quantity,
          accepted: d.accepted,
          comment: d.comment,
        })),
      });
      const canr = results.find((r) => r.docType === "CANR");
      if (!canr || canr.status !== "uploaded") throw new Error(canr?.message || `CANR ${canr?.status ?? "not sent"}`);
      const reason = `Annulation acceptée : demande Galaxus (CANP) du ${day(p.receivedAt)}, réponse envoyée le ${day(now)}.`;
      const applied = await applyAcceptedDecisions(p.orderId, decisions, now, reason);
      await prisma.orderStatusEvent.create({
        data: {
          orderId: p.orderId,
          source: "system",
          type: CANCEL_RESPONSE_EVENT,
          payloadJson: { filename: canr.filename, requestEventId: p.eventId, decisions: JSON.parse(JSON.stringify(decisions)), ...applied },
        },
      });
      const accepted = decisions.filter((d) => d.accepted).length;
      const refused = decisions.length - accepted;
      await notifyNtfy({
        title: `Galaxus : annulation ${p.orderNumber ?? p.galaxusOrderId}`,
        message: `${accepted} acceptée${accepted > 1 ? "s" : ""}, ${refused} refusée${refused > 1 ? "s" : ""}${refused ? " (déjà achetée ou expédiée)" : ""}.`,
        tags: ["galaxus", "canr"],
        dedupeKey: `canr:${p.eventId}`,
      }).catch(() => false);
      out.push({ ...base, filename: canr.filename, status: "uploaded", linesClosed: applied.linesClosed, orderCancelled: applied.orderCancelled });
    } catch (err) {
      out.push({ ...base, filename: null, status: "error", message: (err as Error)?.message ?? String(err) });
    }
  }
  return out;
}
