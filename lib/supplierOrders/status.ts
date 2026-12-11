import { LINE_STATUS_LABEL, PO_ACTIVE, PO_STATUS_LABEL, type LineStatus, type PoStatus } from "./types";

/**
 * The rules of a supplier order, pure: no database, no network. Which step may follow which, what each step
 * writes, when lines may still change, what the order costs.
 */

export class SupplierOrderError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SupplierOrderError";
    this.status = status;
  }
}

const DAY = 86_400_000;

/**
 * Where an order may go from each step. Skipping ahead is allowed (a parcel nobody announced, a supplier paid on
 * delivery); going back is not. RECEIVED and CANCELLED are final.
 */
export const NEXT: Record<PoStatus, readonly PoStatus[]> = {
  DRAFT: ["ORDERED", "CANCELLED"],
  ORDERED: ["PAID", "SHIPPED", "RECEIVED", "CANCELLED"],
  PAID: ["SHIPPED", "RECEIVED", "CANCELLED"],
  SHIPPED: ["RECEIVED", "CANCELLED"],
  RECEIVED: [],
  CANCELLED: [],
};

/** Paid once the parcel had left or arrived: only the payment date is written, the step stays where it is. */
export const PAID_LATE_FROM: readonly PoStatus[] = ["SHIPPED", "RECEIVED"];

/** `scanned`: pairs of the line already counted at the warehouse reception (lib/supplierOrders/autoReceive.ts). */
export type LineFacts = { id: string; status: LineStatus; quantity: number; productName: string; scanned?: number };
export type OrderFacts = { status: PoStatus; paidAt: Date | null; expectedAt: Date | null; lines: LineFacts[] };

export type TransitionInput = {
  /** Why it is cancelled (required once the order was sent). */
  reason?: string | null;
  /** SHIPPED: the parcel number and the carrier, when the supplier gives them. */
  trackingNumber?: string | null;
  carrier?: string | null;
  /** ORDERED: the supplier's usual delay, to date the arrival when nobody did. */
  leadTimeDays?: number | null;
};

export type OrderPatch = {
  status?: PoStatus;
  orderedAt?: Date;
  paidAt?: Date;
  shippedAt?: Date;
  receivedAt?: Date;
  cancelledAt?: Date;
  cancelReason?: string | null;
  expectedAt?: Date;
  trackingNumber?: string;
  carrier?: string;
};

export type LineChange = { id: string; status: LineStatus; at: Date };

export type TransitionPlan = {
  /** Fields of the order to write. No `status`: the step does not change (a late payment). */
  order: OrderPatch;
  /** Lines that change with the order. */
  lines: LineChange[];
};

const clean = (v: unknown, max = 200): string | null => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

const label = (s: PoStatus) => PO_STATUS_LABEL[s];

/** The steps a person may choose from here (buttons). */
export function nextSteps(order: Pick<OrderFacts, "status" | "paidAt">): PoStatus[] {
  const out = [...NEXT[order.status]];
  if (PAID_LATE_FROM.includes(order.status) && !order.paidAt) out.unshift("PAID");
  return out;
}

/** Why the order cannot take this step, in words; null when it can. */
export function transitionError(order: OrderFacts, to: PoStatus, input: TransitionInput = {}): string | null {
  const from = order.status;
  if (to === "PAID" && PAID_LATE_FROM.includes(from)) return order.paidAt ? "Le paiement est déjà noté." : null;
  if (from === to) return `La commande est déjà « ${label(to)} ».`;
  if (!NEXT[from].includes(to)) {
    if (!NEXT[from].length) return `Commande ${label(from).toLowerCase()} : son étape ne change plus.`;
    return `Impossible de passer de « ${label(from)} » à « ${label(to)} ».`;
  }
  const live = order.lines.filter((l) => l.status !== "CANCELLED");
  if (to === "ORDERED") {
    if (!live.length) return "Ajouter au moins une ligne avant de commander.";
    if (live.some((l) => !l.productName.trim() || !Number.isInteger(l.quantity) || l.quantity < 1)) return "Chaque ligne a besoin d'un modèle et d'une quantité.";
  }
  if (to === "RECEIVED" && !live.length) return "Toutes les lignes sont annulées : annuler la commande.";
  if (to === "CANCELLED") {
    if (order.lines.some((l) => l.status === "RECEIVED" || (l.scanned ?? 0) > 0)) return "Des paires sont déjà reçues : annuler seulement les lignes encore attendues.";
    if (from !== "DRAFT" && !clean(input.reason)) return "Dire pourquoi la commande est annulée.";
  }
  return null;
}

/** What a step writes: the dates of the order and the lines it settles. Throws when the step is refused. */
export function planTransition(order: OrderFacts, to: PoStatus, now: Date, input: TransitionInput = {}): TransitionPlan {
  const error = transitionError(order, to, input);
  if (error) throw new SupplierOrderError(error, 409);
  if (to === "PAID" && PAID_LATE_FROM.includes(order.status)) return { order: { paidAt: now }, lines: [] };

  const plan: TransitionPlan = { order: { status: to }, lines: [] };
  const open = order.lines.filter((l) => l.status === "OPEN");
  switch (to) {
    case "ORDERED": {
      plan.order.orderedAt = now;
      const days = input.leadTimeDays;
      if (!order.expectedAt && typeof days === "number" && Number.isInteger(days) && days >= 0) plan.order.expectedAt = new Date(now.getTime() + days * DAY);
      break;
    }
    case "PAID":
      plan.order.paidAt = now;
      break;
    case "SHIPPED": {
      plan.order.shippedAt = now;
      const tracking = clean(input.trackingNumber, 80);
      const carrier = clean(input.carrier, 80);
      if (tracking) plan.order.trackingNumber = tracking;
      if (carrier) plan.order.carrier = carrier;
      break;
    }
    case "RECEIVED":
      plan.order.receivedAt = now;
      plan.lines = open.map((l) => ({ id: l.id, status: "RECEIVED", at: now }));
      break;
    case "CANCELLED":
      plan.order.cancelledAt = now;
      plan.order.cancelReason = clean(input.reason, 500);
      plan.lines = open.map((l) => ({ id: l.id, status: "CANCELLED", at: now }));
      break;
    default:
      break;
  }
  return plan;
}

export type LineAction = "receive" | "cancel";

/** Why this line cannot be received or cancelled now; null when it can. */
export function lineActionError(orderStatus: PoStatus, line: Pick<LineFacts, "status">, action: LineAction): string | null {
  if (orderStatus === "DRAFT") return action === "receive" ? "Passer d'abord la commande en « Commandée »." : "Brouillon : retirer la ligne plutôt que l'annuler.";
  if (!PO_ACTIVE.includes(orderStatus)) return `Commande ${label(orderStatus).toLowerCase()} : ses lignes ne changent plus.`;
  if (line.status !== "OPEN") return `Ligne déjà ${LINE_STATUS_LABEL[line.status].toLowerCase()}.`;
  return null;
}

/**
 * The step an order on its way reaches once no line is expected any more: something arrived → received; every
 * line cancelled → cancelled. A draft and a settled order keep their step.
 */
export function settledStatus(status: PoStatus, lines: Pick<LineFacts, "status">[]): PoStatus {
  if (!PO_ACTIVE.includes(status) || !lines.length) return status;
  if (lines.some((l) => l.status === "OPEN")) return status;
  return lines.some((l) => l.status === "RECEIVED") ? "RECEIVED" : "CANCELLED";
}

/**
 * The step a received order goes back to when one of its lines is expected again (the scan that closed it was
 * cancelled at the warehouse): the furthest step its dates prove, shipped, else paid, else ordered.
 */
export function reopenedStatus(order: { shippedAt: Date | null; paidAt: Date | null }): PoStatus {
  return order.shippedAt ? "SHIPPED" : order.paidAt ? "PAID" : "ORDERED";
}

// ───────────────────────────── What may still change ─────────────────────────────

export const HEADER_FIELDS = ["supplierId", "currency", "shippingFee", "supplierRef", "carrier", "trackingNumber", "expectedAt", "notes"] as const;
export type HeaderField = (typeof HEADER_FIELDS)[number];

/** A draft changes freely; once sent the supplier and the currency stay; once settled only the money and notes. */
export function editableHeaderFields(status: PoStatus): readonly HeaderField[] {
  if (status === "DRAFT") return HEADER_FIELDS;
  if (PO_ACTIVE.includes(status)) return ["shippingFee", "supplierRef", "carrier", "trackingNumber", "expectedAt", "notes"];
  return ["shippingFee", "supplierRef", "notes"];
}

export const LINE_FIELDS = ["productName", "sizeLabel", "gtin", "sku", "imageUrl", "quantity", "unitPrice", "note", "orderBookUnitId"] as const;
export type LineField = (typeof LINE_FIELDS)[number];

/** A draft line changes freely (its customer pair can only be detached); once sent, only its price, reference and note. */
export function editableLineFields(status: PoStatus): readonly LineField[] {
  return status === "DRAFT" ? LINE_FIELDS : ["unitPrice", "sku", "note"];
}

/** Lines are added and removed only while the order is a draft. */
export const canChangeLines = (status: PoStatus): boolean => status === "DRAFT";

// ───────────────────────────── Money ─────────────────────────────

export type Totals = {
  /** Pairs still bought (cancelled lines left out). */
  pairs: number;
  /** Pairs here: lines received, and the pairs already scanned at the warehouse on lines still expected. */
  received: number;
  /** Sum of the priced lines; null when no line has a price yet. */
  goods: number | null;
  /** Lines still bought without a price. */
  missingPrices: number;
  /** Goods + shipping fee; null when neither is known. */
  total: number | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pairs of a line counted received: all of it once received; while expected, the pairs already scanned at the warehouse. */
export function lineReceived(line: { status: LineStatus; quantity: number; scanned?: number }): number {
  if (line.status === "RECEIVED") return line.quantity;
  if (line.status !== "OPEN") return 0;
  return Math.min(Math.max(line.scanned ?? 0, 0), line.quantity);
}

export function orderTotals(lines: { status: LineStatus; quantity: number; unitPrice: number | null; scanned?: number }[], shippingFee: number | null): Totals {
  const live = lines.filter((l) => l.status !== "CANCELLED");
  const priced = live.filter((l) => l.unitPrice !== null && Number.isFinite(l.unitPrice));
  const goods = round2(priced.reduce((sum, l) => sum + l.quantity * (l.unitPrice as number), 0));
  const fee = shippingFee !== null && Number.isFinite(shippingFee) ? shippingFee : null;
  return {
    pairs: live.reduce((n, l) => n + l.quantity, 0),
    received: live.reduce((n, l) => n + lineReceived(l), 0),
    goods: priced.length ? goods : null,
    missingPrices: live.length - priced.length,
    total: priced.length || fee !== null ? round2(goods + (fee ?? 0)) : null,
  };
}

/** Expected and not here a day after the promised date. */
export function isLate(order: { status: PoStatus; expectedAt: Date | null }, now: Date): boolean {
  return PO_ACTIVE.includes(order.status) && order.expectedAt !== null && order.expectedAt.getTime() < now.getTime() - DAY;
}

// ───────────────────────────── References ─────────────────────────────

/** The day of `now` in Zurich, as a reference carries it: 20261210. */
export function referenceDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" }).format(now).replace(/-/g, "");
}

/** CF-20261210-01, -02…: the next number of the day after the references already taken. */
export function nextReference(taken: string[], now: Date): string {
  const prefix = `CF-${referenceDay(now)}-`;
  let max = 0;
  for (const ref of taken) {
    if (!ref.startsWith(prefix)) continue;
    const n = Number(ref.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(2, "0")}`;
}
