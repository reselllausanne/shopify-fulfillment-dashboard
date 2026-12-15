import type { PrismaClient } from "@prisma/client";
import { UNSETTLED_STATES, type BookUnit } from "@/lib/orderbook/book";
import { CHANNEL_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";
import { lateOf } from "@/lib/sav/today";
import { savOrderName } from "@/lib/sav/tasks";
import { OPEN_STAGE_LABEL, type OpenOrderRow, type OpenStage } from "./openOrderStages";

/**
 * « Commandes ouvertes »: every order still waiting for something, all channels, one row per order, read from the
 * order book (one indexed read of the unsettled units; the book is fed by the channel syncs, nothing is asked here).
 */

export { OPEN_STAGE_LABEL, type OpenOrderRow, type OpenStage };

/** Least advanced first: an order is as far as its slowest pair. */
const STAGE_ORDER: Exclude<OpenStage, "PROBLEM">[] = ["TO_BUY", "BOUGHT", "IN_TRANSIT", "TO_PACK", "SHIPPED"];

export type OpenOrderUnit = Pick<
  BookUnit,
  "channel" | "orderKey" | "orderRef" | "state" | "orderedAt" | "eta" | "purchasedAt" | "supplierName" | "tracking" | "express" | "customerName"
> & { stateSource?: string | null; channelOrderId?: string | null };

const DAY = 86_400_000;

/**
 * Pure: where one pair stands, null when it is no longer open. A pair a person declared shipped (« Déjà expédiée »)
 * is closed: no channel will ever confirm it. One scanned out by the warehouse still waits for that confirmation.
 */
export function unitStage(state: string, stateSource?: string | null): Exclude<OpenStage, "PROBLEM"> | null {
  if (state === "HANDED_OVER" && stateSource === "OPERATOR") return null;
  switch (state as UnitState) {
    case "ORDERED":
      return "TO_BUY";
    case "BOUGHT":
      return "BOUGHT";
    case "IN_TRANSIT":
      return "IN_TRANSIT";
    case "ARRIVED":
    case "IN_STOCK":
    case "PICKED":
    case "PACKED":
      return "TO_PACK";
    case "LABELLED":
    case "HANDED_OVER":
      return "SHIPPED";
    default:
      return null;
  }
}

/** Pure: one row per order, problems first, then the oldest. */
export function groupOpenOrders(units: OpenOrderUnit[], now: Date): OpenOrderRow[] {
  const byOrder = new Map<string, OpenOrderUnit[]>();
  for (const u of units) {
    if (!unitStage(u.state, u.stateSource)) continue;
    const key = `${u.channel}:${u.orderKey}`;
    const list = byOrder.get(key);
    if (list) list.push(u);
    else byOrder.set(key, [u]);
  }
  const rows: OpenOrderRow[] = [];
  for (const [key, list] of byOrder) {
    const first = list.reduce((a, b) => (b.orderedAt < a.orderedAt ? b : a));
    const stages = list.map((u) => unitStage(u.state, u.stateSource)!);
    const slowest = STAGE_ORDER.find((s) => stages.includes(s)) ?? "TO_BUY";
    const late = list.map((u) => lateOf(u, now)).find((l) => l !== null) ?? null;
    const stage: OpenStage = late ? "PROBLEM" : slowest;
    const orderName = savOrderName(first.channel, first.orderRef) ?? first.orderRef;
    rows.push({
      key,
      channel: first.channel,
      channelLabel: first.channel in CHANNEL_LABEL ? CHANNEL_LABEL[first.channel as Channel] : first.channel,
      orderRef: first.orderRef,
      orderName,
      // The number Galaxus searches by: on a direct delivery it is not the one of the delivery slip.
      galaxusRef: first.channel === "GALAXUS_DIRECT" && first.channelOrderId && first.channelOrderId !== first.orderRef ? first.channelOrderId : null,
      orderedAt: first.orderedAt.toISOString(),
      items: list.length,
      stage,
      base: slowest,
      stageLabel: late ? `${OPEN_STAGE_LABEL.PROBLEM} (${OPEN_STAGE_LABEL[slowest].toLowerCase()})` : OPEN_STAGE_LABEL[slowest],
      problem: late?.text ?? null,
      ageDays: Math.max(0, Math.floor((now.getTime() - first.orderedAt.getTime()) / DAY)),
      express: list.some((u) => u.express),
      customerName: first.customerName ?? null,
      detailHref: `/sav/commande?q=${encodeURIComponent(orderName)}`,
    });
  }
  return rows.sort((a, b) => Number(b.stage === "PROBLEM") - Number(a.stage === "PROBLEM") || a.orderedAt.localeCompare(b.orderedAt));
}

const MAX_UNITS = 5000;

export async function loadOpenOrders(db: Pick<PrismaClient, "orderBookUnit">, now: Date = new Date()): Promise<{ rows: OpenOrderRow[]; truncated: boolean }> {
  const units = await db.orderBookUnit.findMany({
    where: { state: { in: [...UNSETTLED_STATES] }, closedAt: null },
    select: { channel: true, orderKey: true, orderRef: true, state: true, orderedAt: true, eta: true, purchasedAt: true, supplierName: true, tracking: true, express: true, customerName: true, stateSource: true, channelOrderId: true },
    orderBy: { orderedAt: "asc" },
    take: MAX_UNITS,
  });
  return { rows: groupOpenOrders(units, now), truncated: units.length >= MAX_UNITS };
}
