import { prisma } from "@/app/lib/prisma";
import { buildArrivalByGtinForOrder, sendOutgoingEdi } from "./service";
import { arrivalChanges, arrivalDays, countPostponements, isPostponement, receivedGtins, type ArrivalSent } from "./followUpRules";

/**
 * Delivery-date updates to Galaxus. The only message Galaxus accepts for "the pair arrives later / sooner" is a new
 * ORDR carrying the arrival date per position, sent as often as needed but never in a loop (doc: "do not postpone
 * automatically in a loop"). So: one ORDR per order at most every GALAXUS_ORDR_UPDATE_MIN_H (24 h), and only when a
 * date differs by a day or more from the last ORDR we uploaded.
 *
 * The dates come from the StockX purchases (see buildArrivalByGtinForOrder, + 3 days of handling).
 *
 * Galaxus shows the date to the end customer, so two more rules (2026-12-30, before the switch went on):
 * - a date is pushed back at most GALAXUS_ORDR_MAX_POSTPONES times per order (2); after that a person decides;
 * - no date for a pair that has already reached us: its StockX estimate is a week late by then, the pair leaves
 *   with the next parcel and the dispatch note says so.
 */

export type OrdrUpdateCandidate = {
  orderId: string;
  galaxusOrderId: string;
  orderNumber: string | null;
  changes: Array<{ gtin: string; from: string | null; to: string }>;
  lastSentAt: Date | null;
};

export async function findOrdrUpdateCandidates(opts: { now?: Date; limit?: number; minIntervalMs?: number } = {}): Promise<OrdrUpdateCandidate[]> {
  const now = opts.now ?? new Date();
  const minIntervalMs = opts.minIntervalMs ?? Number(process.env.GALAXUS_ORDR_UPDATE_MIN_H ?? 24) * 3_600_000;
  const limit = opts.limit ?? Number(process.env.GALAXUS_ORDR_UPDATE_MAX_PER_RUN ?? 25);
  const maxPostpones = Math.max(0, Number(process.env.GALAXUS_ORDR_MAX_POSTPONES ?? 2) || 0);
  const orders = await prisma.galaxusOrder.findMany({
    where: {
      cancelledAt: null,
      archivedAt: null,
      ordrSentAt: { not: null },
      createdAt: { gte: new Date(now.getTime() - 60 * 86_400_000) },
      lines: { some: { closedAt: null, warehouseMarkedShippedAt: null } },
    },
    include: { lines: true, shipments: true },
    orderBy: { createdAt: "asc" },
    take: 400,
  });
  if (!orders.length) return [];
  const lastFiles = await prisma.galaxusEdiFile.findMany({
    where: { direction: "OUT", docType: "ORDR", status: "uploaded", orderId: { in: orders.map((o) => o.id) } },
    select: { orderId: true, createdAt: true, payloadJson: true },
    orderBy: { createdAt: "desc" },
  });
  const lastByOrder = new Map<string, { createdAt: Date; arrival: ArrivalSent }>();
  // Every dated ORDR of the order, oldest first: how often its date was already pushed back.
  const historyByOrder = new Map<string, ArrivalSent[]>();
  for (const f of lastFiles) {
    if (!f.orderId) continue;
    const arrival = ((f.payloadJson as { arrival?: ArrivalSent } | null)?.arrival ?? {}) as ArrivalSent;
    if (!lastByOrder.has(f.orderId)) lastByOrder.set(f.orderId, { createdAt: f.createdAt, arrival });
    const history = historyByOrder.get(f.orderId) ?? [];
    history.unshift(arrival);
    historyByOrder.set(f.orderId, history);
  }
  const matches = await prisma.galaxusStockxMatch.findMany({
    where: { galaxusOrderId: { in: orders.map((o) => o.id) } },
    select: { galaxusOrderId: true, galaxusOrderLineId: true, galaxusGtin: true, stockxStatus: true },
  });
  const shippedCounts = await prisma.shipmentItem.groupBy({ by: ["orderId"], where: { orderId: { in: orders.map((o) => o.id) } }, _count: { _all: true } });
  const shipped = new Set(shippedCounts.map((s) => s.orderId));

  const out: OrdrUpdateCandidate[] = [];
  for (const order of orders) {
    if (shipped.has(order.id)) continue;
    const last = lastByOrder.get(order.id) ?? null;
    if (last && now.getTime() - last.createdAt.getTime() < minIntervalMs) continue;
    const openLines = order.lines.filter((l) => !l.closedAt && !l.warehouseMarkedShippedAt);
    const arrivalByGtin = await buildArrivalByGtinForOrder({ ...order, lines: openLines });
    const next = arrivalDays(arrivalByGtin, now);
    const gtinByLine = new Map(order.lines.map((l) => [l.id, l.gtin]));
    const inOurHands = receivedGtins(
      matches.filter((m) => m.galaxusOrderId === order.id).map((m) => ({ gtin: m.galaxusGtin || gtinByLine.get(m.galaxusOrderLineId ?? ""), stockxStatus: m.stockxStatus }))
    );
    for (const gtin of inOurHands) delete next[gtin];
    if (!Object.keys(next).length) continue;
    const changes = arrivalChanges(last?.arrival ?? null, next);
    if (!changes.length) continue;
    if (isPostponement(changes) && countPostponements(historyByOrder.get(order.id) ?? []) >= maxPostpones) continue;
    out.push({ orderId: order.id, galaxusOrderId: order.galaxusOrderId, orderNumber: order.orderNumber, changes, lastSentAt: last?.createdAt ?? null });
    if (out.length >= limit) break;
  }
  return out;
}

export type OrdrUpdateResult = OrdrUpdateCandidate & { status: "uploaded" | "dry_run" | "error"; filename: string | null; message?: string };

export async function sendOrdrUpdates(opts: { dryRun?: boolean; now?: Date; limit?: number } = {}): Promise<OrdrUpdateResult[]> {
  const candidates = await findOrdrUpdateCandidates({ now: opts.now, limit: opts.limit });
  const out: OrdrUpdateResult[] = [];
  for (const c of candidates) {
    if (opts.dryRun) {
      out.push({ ...c, status: "dry_run", filename: null });
      continue;
    }
    try {
      const results = await sendOutgoingEdi({ orderId: c.orderId, types: ["ORDR"], ordrMode: "WITH_ARRIVAL_DATES", ordrAllowPartialDates: true });
      const ordr = results.find((r) => r.docType === "ORDR");
      if (!ordr || ordr.status !== "uploaded") throw new Error(ordr?.message || `ORDR ${ordr?.status ?? "not sent"}`);
      out.push({ ...c, status: "uploaded", filename: ordr.filename });
    } catch (err) {
      out.push({ ...c, status: "error", filename: null, message: (err as Error)?.message ?? String(err) });
    }
  }
  return out;
}
