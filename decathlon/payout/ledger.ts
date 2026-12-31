import { decathlonPayout } from "@/decathlon/stock/pricing";

/**
 * The money Decathlon owes, recomputed from its own transaction log (Mirakl TL02). PURE.
 *
 * Per order line Mirakl writes: ORDER_AMOUNT (price without VAT) + ORDER_AMOUNT_TAX, then takes back the VAT it pays
 * itself (OPERATOR_REMITTED_…) and its commission; a refund writes the same lines the other way round. Fees and
 * transfers are lines without an order. Checked on all of 2026: 447 sales and 146 refunds, none off by more than 2 cents.
 */
export type MiraklTransaction = {
  type: string;
  amount: number;
  balance?: number | null;
  payment_state?: string | null;
  date_created: string;
  entities?: { order?: { id?: string }; order_line?: { id?: string }; refund?: { id?: string } } | null;
};

export type PayoutLine = {
  orderId: string;
  lineId: string;
  soldAt: string;
  /** What the customer paid, VAT included. */
  price: number;
  commission: number;
  vat: number;
  refunded: number;
  refundedAt: string | null;
  /** What this line really brings, refunds deducted. */
  net: number;
  paid: boolean;
};

export type PayoutProblem = { kind: "AMOUNT" | "FEE_UNKNOWN" | "REFUND_WITHOUT_PAIR" | "NOT_REFUNDED" | "BALANCE"; ref: string | null; chf: number; words: string };

export type PayoutLedger = {
  /** What Decathlon holds for us; negative = we owe them, the next sales pay it first. */
  balanceChf: number;
  lines: PayoutLine[];
  feesChf: number;
  unknown: MiraklTransaction[];
  transfers: { at: string; chf: number }[];
};

const SALE = new Set(["ORDER_AMOUNT", "ORDER_AMOUNT_TAX", "ORDER_SHIPPING_AMOUNT", "ORDER_SHIPPING_AMOUNT_TAX"]);
const SALE_VAT = new Set(["OPERATOR_REMITTED_ORDER_AMOUNT_TAX", "OPERATOR_REMITTED_ORDER_SHIPPING_AMOUNT_TAX"]);
const COMMISSION = new Set(["COMMISSION_FEE", "COMMISSION_VAT"]);
const REFUND = new Set(["REFUND_ORDER_AMOUNT", "REFUND_ORDER_AMOUNT_TAX", "REFUND_ORDER_SHIPPING_AMOUNT", "REFUND_ORDER_SHIPPING_AMOUNT_TAX"]);
const REFUND_BACK = new Set(["OPERATOR_REMITTED_REFUND_ORDER_AMOUNT_TAX", "OPERATOR_REMITTED_REFUND_ORDER_SHIPPING_AMOUNT_TAX", "REFUND_COMMISSION_FEE", "REFUND_COMMISSION_VAT"]);
/** Known monthly charges: subscription and « Data as a service » (invoiced by hand). */
const FEES = new Set(["SUBSCRIPTION_FEE", "SUBSCRIPTION_VAT", "MANUAL_INVOICE", "MANUAL_INVOICE_VAT", "MANUAL_CREDIT", "MANUAL_CREDIT_VAT"]);

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function buildPayoutLedger(log: MiraklTransaction[]): PayoutLedger {
  const lines = new Map<string, PayoutLine>();
  const out: PayoutLedger = { balanceChf: 0, lines: [], feesChf: 0, unknown: [], transfers: [] };
  let last: MiraklTransaction | null = null;
  for (const t of log) {
    const amount = Number(t.amount) || 0;
    // The log comes newest first; the balance is the one of the newest line whatever the order received.
    if (t.balance != null && (!last || t.date_created > last.date_created)) last = t;
    if (t.type === "PAYMENT") {
      out.transfers.push({ at: t.date_created, chf: r2(-amount) });
      continue;
    }
    const lineId = t.entities?.order_line?.id;
    const known = SALE.has(t.type) || SALE_VAT.has(t.type) || COMMISSION.has(t.type) || REFUND.has(t.type) || REFUND_BACK.has(t.type);
    if (!lineId || !known) {
      if (FEES.has(t.type)) out.feesChf += -amount;
      else if (Math.abs(amount) > 0.004) out.unknown.push(t);
      continue;
    }
    const l = lines.get(lineId) ?? { orderId: String(t.entities?.order?.id ?? ""), lineId, soldAt: t.date_created, price: 0, commission: 0, vat: 0, refunded: 0, refundedAt: null, net: 0, paid: false };
    lines.set(lineId, l);
    l.net += amount;
    if (SALE.has(t.type)) l.price += amount;
    if (SALE_VAT.has(t.type)) l.vat += -amount;
    if (COMMISSION.has(t.type)) l.commission += -amount;
    if (REFUND.has(t.type)) {
      l.refunded += -amount;
      if (!l.refundedAt || t.date_created > l.refundedAt) l.refundedAt = t.date_created;
    }
    if (SALE.has(t.type) && t.date_created < l.soldAt) l.soldAt = t.date_created;
    if (t.type === "ORDER_AMOUNT") l.paid = t.payment_state === "PAID";
  }
  for (const l of lines.values()) out.lines.push({ ...l, price: r2(l.price), commission: r2(l.commission), vat: r2(l.vat), refunded: r2(l.refunded), net: r2(l.net) });
  out.lines.sort((a, b) => (a.soldAt < b.soldAt ? 1 : -1));
  out.transfers.sort((a, b) => (a.at < b.at ? 1 : -1));
  out.feesChf = r2(out.feesChf);
  out.balanceChf = r2(Number(last?.balance ?? 0));
  return out;
}

/** What a line must bring: the part the customer kept, less 17 % and the VAT. */
export function expectedNet(l: Pick<PayoutLine, "price" | "refunded">): number {
  return decathlonPayout(r2(l.price - l.refunded));
}

export type ReturnFact = {
  orderId: string;
  lineId: string | null;
  /** The parcel was opened at the desk. */
  checkedAt: string | null;
  checkedOk: boolean;
  completed: boolean;
};

/** A sale cancelled before it left has no pair to bring back. */
export type ShipFact = { lineId: string; shipped: boolean };

const DAY = 86_400_000;
const chf = (n: number) => `${n.toFixed(2)} CHF`;
/** A cent per deduction, in and out. */
const TOLERANCE = 0.05;
/** A refund decided before the parcel arrives (Decathlon's own service) gets this long to be followed by the pair. */
const PAIR_BACK_DAYS = 21;

/** Only what somebody must look at, dearest first. `since` = the day the shop reopened: older cases are settled history. */
export function payoutProblems(input: { ledger: PayoutLedger; returns: ReturnFact[]; shipments: ShipFact[]; since: string; now: Date }): PayoutProblem[] {
  const { ledger, now } = input;
  const out: PayoutProblem[] = [];
  const recent = ledger.lines.filter((l) => l.soldAt >= input.since);
  const returnsOf = (l: PayoutLine) => input.returns.filter((r) => (r.lineId ? r.lineId === l.lineId : r.orderId === l.orderId));
  const shipped = new Map(input.shipments.map((s) => [s.lineId, s.shipped]));
  for (const l of recent) {
    const gap = r2(expectedNet(l) - l.net);
    if (gap > TOLERANCE) out.push({ kind: "AMOUNT", ref: l.orderId, chf: gap, words: `Decathlon verse ${chf(l.net)} au lieu de ${chf(expectedNet(l))} : commission ou TVA plus forte que prévu, ou commission pas rendue sur un remboursement.` });
    if (l.refunded > 0.004 && shipped.get(l.lineId) && !returnsOf(l).some((r) => r.checkedAt) && now.getTime() - Date.parse(l.refundedAt ?? l.soldAt) > PAIR_BACK_DAYS * DAY) {
      out.push({ kind: "REFUND_WITHOUT_PAIR", ref: l.orderId, chf: l.refunded, words: `Client remboursé de ${chf(l.refunded)} mais la paire n'est jamais revenue ici : la réclamer à Decathlon.` });
    }
  }
  for (const r of input.returns) {
    if (!r.checkedOk || !r.checkedAt || r.checkedAt < input.since || now.getTime() - Date.parse(r.checkedAt) < DAY) continue;
    const l = ledger.lines.find((x) => (r.lineId ? x.lineId === r.lineId : x.orderId === r.orderId));
    if (r.completed && (!l || l.refunded > 0.004)) continue;
    out.push({ kind: "NOT_REFUNDED", ref: r.orderId, chf: l?.price ?? 0, words: "Paire revenue en bon état, client pas encore remboursé : l'essai automatique continue." });
  }
  for (const t of ledger.unknown.filter((x) => x.date_created >= input.since)) {
    out.push({ kind: "FEE_UNKNOWN", ref: t.entities?.order?.id ?? null, chf: r2(Math.abs(t.amount)), words: `${t.amount < 0 ? "Frais" : "Crédit"} inconnu de ${chf(Math.abs(t.amount))} (${t.type.toLowerCase().replaceAll("_", " ")}).` });
  }
  if (ledger.balanceChf < -0.004) {
    out.push({ kind: "BALANCE", ref: null, chf: -ledger.balanceChf, words: `Nous devons ${chf(-ledger.balanceChf)} à Decathlon : les prochaines ventes le remboursent d'abord, et un remboursement client peut être refusé en attendant.` });
  }
  return out.sort((a, b) => b.chf - a.chf);
}

/** The month so far in four figures, for the Decathlon page. */
export function payoutSummary(ledger: PayoutLedger, now: Date, days = 30): { sales: number; salesChf: number; refundedChf: number; netChf: number; days: number } {
  const from = new Date(now.getTime() - days * DAY).toISOString();
  const l = ledger.lines.filter((x) => x.soldAt >= from);
  const sum = (f: (x: PayoutLine) => number) => r2(l.reduce((n, x) => n + f(x), 0));
  return { sales: l.length, salesChf: sum((x) => x.price), refundedChf: sum((x) => x.refunded), netChf: sum((x) => x.net), days };
}
