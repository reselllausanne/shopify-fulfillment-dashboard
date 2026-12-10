import { STATE_LABEL, STATE_RANK, type UnitState } from "@/lib/orderbook/types";
import type { LineStatus, PoStatus } from "./types";

/**
 * What the order book must say about the pairs a supplier order buys for customer orders. Pure: compares what the
 * order says with what each pair (OrderBookUnit) carries and lists the writes, which lib/supplierOrders/book.ts
 * hands to the book's own functions (setUnitSupply, cancelUnitSupply). Running it twice writes nothing the second
 * time.
 *
 *   order sent (ORDERED, PAID)  → the pair is bought: supplier, reference CF-…, purchase date, expected date
 *   order SHIPPED               → on its way (parcel number when the supplier gave one)
 *   line received               → the pair has arrived
 *   line cancelled              → the purchase fell through: the pair is to buy again
 *
 * A pair is never taken from another live purchase (StockX, a shop, another supplier order), never written once it
 * is in a parcel, gone or cancelled by the customer: those are reported, not written. A received line whose pair
 * then went on to its customer (picked, packed, sent) is the normal end: nothing written, nothing reported.
 */

export type BookUnitFacts = {
  id: string;
  state: string;
  supplierName: string | null;
  supplierRef: string | null;
  tracking: string | null;
  eta: Date | null;
  purchasedAt: Date | null;
  supplyCancelledAt: Date | null;
};

export type BookOrderFacts = {
  reference: string;
  status: PoStatus;
  supplierName: string;
  orderedAt: Date | null;
  expectedAt: Date | null;
  shippedAt: Date | null;
  trackingNumber: string | null;
};

export type BookLineFacts = { id: string; status: LineStatus; receivedAt: Date | null; orderBookUnitId: string | null };

export type SupplyWrite = {
  supplierName: string;
  supplierRef: string;
  purchasedAt: Date;
  eta: Date | null;
  tracking: string | null;
  shippedAt?: Date;
  deliveredAt?: Date;
  note: string;
};

export type BookStep =
  | { kind: "supply"; lineId: string; unitId: string; write: SupplyWrite }
  | { kind: "cancel"; lineId: string; unitId: string; note: string }
  | { kind: "skip"; lineId: string; unitId: string; text: string };

/** States in which a purchase may still be written on the pair. */
const WRITABLE: readonly string[] = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK"];
/** States that mean "a purchase is under way or done" for this pair. */
const SUPPLIED: readonly string[] = ["BOUGHT", "IN_TRANSIT", "ARRIVED"];
/** States a pair reaches once it was here and went on to its customer: picked, packed, sent. */
const SERVED: readonly string[] = ["PICKED", "PACKED", "LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED"];

const sameRef = (a: string | null | undefined, b: string | null | undefined) => {
  const x = String(a ?? "").trim().toUpperCase();
  return x !== "" && x === String(b ?? "").trim().toUpperCase();
};
const sameTime = (a: Date | null | undefined, b: Date | null | undefined) => (a ? a.getTime() : null) === (b ? b.getTime() : null);

/**
 * The line was received, the purchase on the pair is this order's, and the pair then went on to its customer:
 * the normal end of a line bought for a customer order. Nothing to write, nothing to warn about (the pair does
 * not "go to stock": it is the one that was picked and sent).
 */
function servedFromThisOrder(unit: BookUnitFacts, reference: string, line: Pick<BookLineFacts, "status">): boolean {
  return line.status === "RECEIVED" && SERVED.includes(unit.state) && sameRef(unit.supplierRef, reference);
}

/** The other live purchase this pair carries ("STOCKX 03-ABC"), or null. */
export function boughtElsewhere(unit: BookUnitFacts, reference: string): string | null {
  if (!SUPPLIED.includes(unit.state) || unit.supplyCancelledAt) return null;
  if (sameRef(unit.supplierRef, reference)) return null;
  if (!unit.supplierRef && !unit.supplierName) return null;
  return [unit.supplierName, unit.supplierRef].filter(Boolean).join(" ");
}

/** Why a purchase is not written on this pair any more, in words; null when it may be. */
export function closedText(state: string): string | null {
  if (WRITABLE.includes(state)) return null;
  if (state === "CANCELLED") return "Commande client annulée : la paire ira en stock.";
  if (state === "RETURNED") return "Paire retournée par le client : la paire ira en stock.";
  if (state === "PICKED" || state === "PACKED") return `Déjà servie depuis le stock (${STATE_LABEL[state as UnitState].toLowerCase()}) : la paire ira en stock.`;
  return "Déjà partie chez le client : la paire ira en stock.";
}

/** What a line asks of its pair, or null when there is nothing to warn about. Shown next to the line. */
export function unitWarning(unit: BookUnitFacts | null, reference: string, line: Pick<BookLineFacts, "status">): string | null {
  if (!unit) return "Paire introuvable dans le carnet.";
  if (line.status === "CANCELLED") return null;
  if (servedFromThisOrder(unit, reference, line)) return null;
  const closed = closedText(unit.state);
  if (closed) return closed;
  const other = boughtElsewhere(unit, reference);
  return other ? `Déjà achetée ailleurs (${other}).` : null;
}

/** Lines of a draft whose pair was bought elsewhere meanwhile: the order is not sent with them. */
export function orderConflicts(lines: BookLineFacts[], units: Map<string, BookUnitFacts>, reference: string): { lineId: string; text: string }[] {
  const out: { lineId: string; text: string }[] = [];
  for (const line of lines) {
    if (line.status === "CANCELLED" || !line.orderBookUnitId) continue;
    const unit = units.get(line.orderBookUnitId);
    const other = unit ? boughtElsewhere(unit, reference) : null;
    if (other) out.push({ lineId: line.id, text: other });
  }
  return out;
}

function wantedState(write: Pick<SupplyWrite, "deliveredAt" | "shippedAt" | "tracking">): UnitState {
  return write.deliveredAt ? "ARRIVED" : write.tracking || write.shippedAt ? "IN_TRANSIT" : "BOUGHT";
}

function moves(state: string, wanted: UnitState): boolean {
  return (state === "ORDERED" || state === "BOUGHT" || state === "IN_TRANSIT") && STATE_RANK[wanted] > STATE_RANK[state as UnitState];
}

function noteFor(order: BookOrderFacts, wanted: UnitState, moving: boolean, tracking: string | null): string {
  const head = `Commande fournisseur ${order.reference}`;
  if (!moving) return `${head} mise à jour (fournisseur, dates, suivi).`;
  if (wanted === "ARRIVED") return `${head} : paire reçue.`;
  if (wanted === "IN_TRANSIT") return `${head} : expédiée par le fournisseur${tracking ? `, colis ${tracking}` : ""}.`;
  return `${head} (${order.supplierName}) : commandée.`;
}

/** The writes that bring every pair of the order in line with it. */
export function planBookSteps(order: BookOrderFacts, lines: BookLineFacts[], units: Map<string, BookUnitFacts>, now: Date): BookStep[] {
  if (order.status === "DRAFT") return [];
  const steps: BookStep[] = [];
  const shipped = order.status === "SHIPPED" || order.shippedAt !== null;
  for (const line of lines) {
    const unitId = line.orderBookUnitId;
    if (!unitId) continue;
    const unit = units.get(unitId);
    if (!unit) {
      if (line.status !== "CANCELLED") steps.push({ kind: "skip", lineId: line.id, unitId, text: "Paire introuvable dans le carnet." });
      continue;
    }
    const ours = sameRef(unit.supplierRef, order.reference);
    if (line.status === "CANCELLED") {
      if (ours && !unit.supplyCancelledAt && (unit.state === "BOUGHT" || unit.state === "IN_TRANSIT")) {
        steps.push({ kind: "cancel", lineId: line.id, unitId, note: `Commande fournisseur ${order.reference} : ligne annulée, paire à racheter.` });
      }
      continue;
    }
    if (servedFromThisOrder(unit, order.reference, line)) continue;
    const closed = closedText(unit.state);
    if (closed) {
      steps.push({ kind: "skip", lineId: line.id, unitId, text: closed });
      continue;
    }
    const other = boughtElsewhere(unit, order.reference);
    if (other) {
      steps.push({ kind: "skip", lineId: line.id, unitId, text: `Déjà achetée ailleurs (${other}) : rien écrit.` });
      continue;
    }

    const tracking = shipped ? (order.trackingNumber ?? null) : null;
    const write: SupplyWrite = {
      supplierName: order.supplierName.slice(0, 80),
      supplierRef: order.reference,
      purchasedAt: order.orderedAt ?? now,
      eta: order.expectedAt,
      tracking,
      note: "",
    };
    if (line.status === "RECEIVED") write.deliveredAt = line.receivedAt ?? now;
    else if (shipped) write.shippedAt = order.shippedAt ?? now;
    const wanted = wantedState(write);
    const moving = moves(unit.state, wanted);
    const changed =
      !ours ||
      unit.supplyCancelledAt !== null ||
      unit.supplierName !== write.supplierName ||
      !sameTime(unit.purchasedAt, write.purchasedAt) ||
      !sameTime(unit.eta, write.eta) ||
      (unit.tracking ?? null) !== write.tracking ||
      moving;
    if (!changed) continue;
    write.note = noteFor(order, wanted, moving, tracking);
    steps.push({ kind: "supply", lineId: line.id, unitId, write });
  }
  return steps;
}
