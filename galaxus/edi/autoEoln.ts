import { prisma } from "@/app/lib/prisma";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/refundRelease";
import { notifyNtfy } from "@/lib/notify/ntfy";
import type { EdiCancelItem } from "./opentrans/cancel";
import { eolnEligible, eolnLineServedByStockxBuyer, type VerdictReading } from "./followUpRules";
import { sendOutgoingEdi } from "./service";
import { CANCEL_REQUEST_EVENT, CANCEL_RESPONSE_EVENT } from "./cancelRequests";

/**
 * EOLN by itself: a Galaxus position the StockX buyer cannot serve (no seller left, far too expensive) for long
 * enough is cancelled at Galaxus, then closed on our side so nothing else tries to buy or invoice it.
 *
 * Only lines the StockX buyer serves: partner stock (NER_, GLD_), our own shelf (WHS_) and lines with a buy-source
 * override are delivered another way and are never cancelled here (see EOLN_UNBUYABLE_STATUSES).
 *
 * Théo, 2026-12-15: "tout ce qui est vendu et qu'il n'y a plus d'offres chez le vendeur ou que c'est beaucoup trop
 * cher, ça on peut automatiquement envoyer", with the whole history closed behind it.
 *
 * Guards: the verdicts must have said "unbuyable" without interruption for GALAXUS_EOLN_MIN_AGE_H (48 h), with at
 * least two readings; nothing bought or shipped for the line; no cancel request pending (the CANR answers that);
 * at most GALAXUS_EOLN_MAX_PER_RUN orders per pass.
 */

export const SUPPLIER_CANCEL_SENT_EVENT = "SUPPLIER_CANCEL_SENT";

export type EolnCandidate = {
  orderId: string;
  galaxusOrderId: string;
  orderNumber: string | null;
  lines: Array<{ lineId: string; item: EdiCancelItem; statuses: string[] }>;
};

export async function findEolnCandidates(opts: { now?: Date; minAgeMs?: number; orderMinAgeMs?: number; limit?: number } = {}): Promise<EolnCandidate[]> {
  const now = opts.now ?? new Date();
  const minAgeMs = opts.minAgeMs ?? Number(process.env.GALAXUS_EOLN_MIN_AGE_H ?? 48) * 3_600_000;
  const orderMinAgeMs = opts.orderMinAgeMs ?? minAgeMs;
  const limit = opts.limit ?? Number(process.env.GALAXUS_EOLN_MAX_PER_RUN ?? 10);

  const lines = await prisma.galaxusOrderLine.findMany({
    where: {
      closedAt: null,
      warehouseMarkedShippedAt: null,
      quantity: { gt: 0 },
      order: { cancelledAt: null, archivedAt: null, orderDate: { lte: new Date(now.getTime() - orderMinAgeMs) } },
    },
    select: {
      id: true,
      orderId: true,
      supplierPid: true,
      supplierVariantId: true,
      supplierSku: true,
      providerKey: true,
      productName: true,
      description: true,
      gtin: true,
      buyerPid: true,
      quantity: true,
      stockxMatches: { select: { stockxStatus: true } },
      externalBuys: { where: { cancelledAt: null }, select: { id: true } },
      order: { select: { galaxusOrderId: true, orderNumber: true } },
    },
    take: 2000,
    orderBy: { createdAt: "asc" },
  });
  const open = lines.filter(
    (l) => eolnLineServedByStockxBuyer(l) && l.stockxMatches.every((m) => isTerminalStockxBuyStatus(m.stockxStatus)) && l.externalBuys.length === 0
  );
  if (!open.length) return [];

  const orderIds = [...new Set(open.map((l) => l.orderId))];
  const [shipped, cancelEvents] = await Promise.all([
    prisma.shipmentItem.groupBy({ by: ["orderId"], where: { orderId: { in: orderIds } }, _count: { _all: true } }),
    prisma.orderStatusEvent.findMany({ where: { orderId: { in: orderIds }, type: { in: [CANCEL_REQUEST_EVENT, CANCEL_RESPONSE_EVENT] } }, select: { orderId: true, type: true, createdAt: true } }),
  ]);
  const shippedOrders = new Set(shipped.map((s) => s.orderId));
  const pendingCancel = new Set<string>();
  const lastReq = new Map<string, Date>();
  const lastRes = new Map<string, Date>();
  for (const e of cancelEvents) (e.type === CANCEL_REQUEST_EVENT ? lastReq : lastRes).set(e.orderId, e.createdAt);
  for (const [orderId, at] of lastReq) if (!(lastRes.get(orderId) && (lastRes.get(orderId) as Date) >= at)) pendingCancel.add(orderId);

  const keys: string[] = [];
  const keysByLine = new Map<string, string[]>();
  for (const l of open) {
    if (shippedOrders.has(l.orderId) || pendingCancel.has(l.orderId)) continue;
    const ks = Array.from({ length: l.quantity }, (_, i) => `galaxus:${l.id}:${i}`);
    keysByLine.set(l.id, ks);
    keys.push(...ks);
  }
  if (!keys.length) return [];
  const verdicts = await prisma.buyerLineVerdict.findMany({
    where: { lineKey: { in: keys }, decidedAt: { gte: new Date(now.getTime() - 14 * 86_400_000) } },
    select: { lineKey: true, status: true, decidedAt: true },
    orderBy: { decidedAt: "desc" },
  });
  const byKey = new Map<string, VerdictReading[]>();
  for (const v of verdicts) {
    const arr = byKey.get(v.lineKey) ?? [];
    arr.push({ status: v.status, decidedAt: v.decidedAt });
    byKey.set(v.lineKey, arr);
  }

  const byOrder = new Map<string, EolnCandidate>();
  for (const l of open) {
    const ks = keysByLine.get(l.id);
    if (!ks) continue;
    const readings = ks.map((k) => byKey.get(k) ?? []);
    if (!readings.every((r) => eolnEligible(r, now, minAgeMs))) continue;
    const cand = byOrder.get(l.orderId) ?? { orderId: l.orderId, galaxusOrderId: l.order.galaxusOrderId, orderNumber: l.order.orderNumber, lines: [] };
    cand.lines.push({
      lineId: l.id,
      item: { supplierPid: l.supplierPid ?? l.providerKey ?? null, gtin: l.gtin, buyerPid: l.buyerPid ?? null, quantity: l.quantity },
      statuses: [...new Set(readings.flat().map((r) => r.status))],
    });
    byOrder.set(l.orderId, cand);
  }
  return [...byOrder.values()].slice(0, limit);
}

export type EolnResult = EolnCandidate & { status: "uploaded" | "dry_run" | "error"; filename: string | null; message?: string; orderCancelled: boolean };

const day = (d: Date) => d.toISOString().slice(0, 10);

export async function sendAutoEoln(opts: { dryRun?: boolean; now?: Date; limit?: number } = {}): Promise<EolnResult[]> {
  const now = opts.now ?? new Date();
  const candidates = await findEolnCandidates({ now, limit: opts.limit });
  const out: EolnResult[] = [];
  for (const c of candidates) {
    if (opts.dryRun) {
      out.push({ ...c, status: "dry_run", filename: null, orderCancelled: false });
      continue;
    }
    try {
      const results = await sendOutgoingEdi({ orderId: c.orderId, types: ["EOLN"], eolnItems: c.lines.map((l) => l.item) });
      const eoln = results.find((r) => r.docType === "EOLN");
      if (!eoln || eoln.status !== "uploaded") throw new Error(eoln?.message || `EOLN ${eoln?.status ?? "not sent"}`);
      const reason = `Non livrable (${c.lines.map((l) => l.statuses.join("/")).join(", ")}) : annulation EOLN envoyée à Galaxus le ${day(now)}.`;
      await prisma.galaxusOrderLine.updateMany({ where: { id: { in: c.lines.map((l) => l.lineId) }, closedAt: null }, data: { closedAt: now, closedReason: reason } });
      const left = await prisma.galaxusOrderLine.findMany({ where: { orderId: c.orderId }, select: { closedAt: true, warehouseMarkedShippedAt: true } });
      const shipped = await prisma.shipmentItem.count({ where: { orderId: c.orderId } });
      let orderCancelled = false;
      if (left.every((l) => l.closedAt) && shipped === 0 && !left.some((l) => l.warehouseMarkedShippedAt)) {
        orderCancelled = (await prisma.galaxusOrder.updateMany({ where: { id: c.orderId, cancelledAt: null }, data: { cancelledAt: now, cancelReason: reason } })).count > 0;
      }
      await prisma.orderStatusEvent.create({
        data: { orderId: c.orderId, source: "system", type: SUPPLIER_CANCEL_SENT_EVENT, payloadJson: { filename: eoln.filename, lines: JSON.parse(JSON.stringify(c.lines)), orderCancelled } },
      });
      await notifyNtfy({
        title: `Galaxus : ${c.orderNumber ?? c.galaxusOrderId} annulée (EOLN)`,
        message: `${c.lines.length} position${c.lines.length > 1 ? "s" : ""} non livrable${c.lines.length > 1 ? "s" : ""} : ${c.lines.map((l) => l.statuses.join("/")).join(", ")}.`,
        tags: ["galaxus", "eoln"],
        dedupeKey: `eoln:${c.orderId}:${day(now)}`,
      }).catch(() => false);
      out.push({ ...c, status: "uploaded", filename: eoln.filename, orderCancelled });
    } catch (err) {
      out.push({ ...c, status: "error", filename: null, message: (err as Error)?.message ?? String(err), orderCancelled: false });
    }
  }
  return out;
}
