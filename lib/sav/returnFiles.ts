import { feePolicyFor, isEuCountry, isVoluntaryReturnReason, quoteReturnRefund, type ReturnRefundQuote } from "./returnFees";
import type { SavLine, SavOrder } from "./rules";
import { exchangeOf, exchangeWord, type ExchangeState } from "./exchangeState";

/**
 * A Shopify return file (MarketplaceReturn) as the SAV order file shows it: which articles went back, at what
 * price, from which delivery, and where the file stands. Pure: the caller reads the row and the live order lines.
 *
 * The price is what the customer paid for the order line (after discounts), not the catalogue price the return
 * file keeps: the refund is computed on what was paid.
 *
 * The 14 days run from the delivery to the customer's request: the date of the return in Shopify
 * (rawJson.return.createdAt, written by the return sync), not the day our file was opened, which can be days
 * later when a request is accepted late. Unknown: the file date stands in, and the screens say so.
 */

export type SavReturnItem = {
  title: string;
  size: string | null;
  sku: string | null;
  quantity: number;
  /** Paid for one unit: from the order line when found, else the catalogue price of the return file. */
  unitPrice: number;
  /** The order line this unit came from, when found. */
  lineId: string | null;
  priceFromOrder: boolean;
};

export type SavReturnFile = {
  id: string;
  /** Shopify name of the return (#8101-R1), when known. */
  name: string | null;
  /** Where it stands, in words. */
  status: string;
  /** pending_receipt | failed | inspecting | inspected | refunding | completed | rejected */
  localStatus: string;
  /** When our file was opened. */
  createdAt: string;
  /** When the customer asked for the return in Shopify, when known. */
  requestedAt: string | null;
  /** Tracking number of the return label. */
  label: string | null;
  reasonCode: string | null;
  reasonLabel: string | null;
  currency: string;
  items: SavReturnItem[];
  /** Order lines in this return. */
  lineIds: string[];
  /** Earliest delivery (or estimate) of those lines: the start of the 14 days. */
  deliveredAt: string | null;
  /** Check of the pair at reception (ops console). */
  inspection: { condition: string; restocked: boolean; note: string | null } | null;
  /** The refund already made on this file. */
  refund: { method: string; amount: number } | null;
  /**
   * A parcel of ours that came back undelivered (lib/outboundTracking/returnFile.ts): no Shopify return behind it,
   * so the refund goes through the order itself (refundCreate), in full, never through returnProcess.
   */
  undeliverable: boolean;
  /** That parcel left again (lib/outboundTracking/resent.ts): the file is over, this is the number the customer has. */
  resent: { trackingNumber: string } | null;
  /** False: the SAV opened this return for store credit without the CHF 10 (size or model changed by the customer himself). */
  creditBonus: boolean;
  /** A size exchange (lib/sav/exchangeState.ts): where it stands, in words. Null: a plain return. */
  exchange: { state: ExchangeState; word: string; sizes: string[]; forced: boolean } | null;
};

export type ReturnRow = {
  id: string;
  externalReturnId?: string | null;
  externalOrderLineId: string | null;
  productId: string | null;
  productTitle: string | null;
  sku: string | null;
  quantity: number | null;
  returnAmount: unknown;
  currency: string | null;
  localStatus: string;
  createdAt: Date | string;
  returnLabelNumber: string | null;
  returnReasonCode: string | null;
  returnReasonLabel: string | null;
  rawJson: unknown;
};

export const RETURN_WORDS: Record<string, string> = {
  pending_receipt: "en attente de réception",
  inspecting: "en contrôle",
  inspected: "contrôlé, remboursement à faire",
  refunding: "remboursement en cours",
  completed: "terminé, remboursé",
  rejected: "refusé",
  failed: "en erreur",
  canceled: "annulé",
  canceled_on_shopify: "annulé sur Shopify, à remettre à plat",
  closed_on_shopify: "fermé sur Shopify, à remettre à plat",
  declined_on_shopify: "refusé sur Shopify, à remettre à plat",
  missing_on_shopify: "introuvable sur Shopify, à remettre à plat",
};

/** A parcel that came back undelivered, then left again: not a return. */
export const RESENT_WORD = "colis revenu, renvoyé au client";

/** Said wherever the window is counted from the file date because the request date is not known. */
export const REQUEST_DATE_UNKNOWN = "date de demande inconnue, date du dossier utilisée";

/** The moment the 14 days are counted to: the customer's request when known, else the day our file was opened. */
export function returnRequestDate(file: Pick<SavReturnFile, "requestedAt" | "createdAt">): { at: string; known: boolean } {
  return file.requestedAt ? { at: file.requestedAt, known: true } : { at: file.createdAt, known: false };
}

/**
 * What a return file gives back by the rule of 2026-12-09: the same quote on the order file and in the preview.
 * A defect or a wrong article takes no fee; an undelivered parcel is paid back in full (lib/sav/returnFees.ts).
 */
export function quoteReturnFile(
  file: Pick<SavReturnFile, "items" | "deliveredAt" | "requestedAt" | "createdAt"> & Partial<Pick<SavReturnFile, "reasonCode" | "undeliverable" | "creditBonus">>,
  order: { currency: string; countryCode: string | null }
): ReturnRefundQuote {
  return quoteReturnRefund({
    items: file.items,
    currency: order.currency,
    deliveredAt: file.deliveredAt,
    requestedAt: returnRequestDate(file).at,
    countryCode: order.countryCode,
    policy: feePolicyFor({ reasonCode: file.reasonCode ?? null, undeliverable: file.undeliverable ?? false, creditBonus: file.creditBonus ?? null }),
  });
}

/** A file that brings nothing back: refused, cancelled, or lost on the shop's side. */
const NO_RETURN_STATUS = new Set(["rejected", "failed", "canceled", "canceled_on_shopify", "declined_on_shopify", "missing_on_shopify"]);

/**
 * Does this return bring back the whole order? Asked for an EU withdrawal: the standard delivery cost is refunded
 * only when the customer keeps nothing of the order (lib/sav/returnFees.ts).
 * - WHOLE: every article still on the order is sent and is in this file, in full quantity. A line already removed
 *   (cancelled, or returned and refunded earlier) no longer counts: the customer does not hold it. Once the file
 *   itself is refunded the shop has taken its units off the order: whole when nothing is left on it;
 * - PARTIAL: the customer keeps an article, still has one to come, or exchanges one;
 * - OTHER_RETURNS: the rest of the order sits in other return files that are not refused (an undelivered parcel
 *   that came back counts): whole only if they all come back;
 * - UNKNOWN: an article of the file is not found on the order, or no line is left to compare with.
 * The sheet says OTHER_RETURNS and UNKNOWN as they are, it never guesses.
 */
export type ReturnCoverage = "WHOLE" | "PARTIAL" | "OTHER_RETURNS" | "UNKNOWN";

export function returnCoverage(file: Pick<SavReturnFile, "id" | "items"> & Partial<Pick<SavReturnFile, "refund">>, lines: Pick<SavLine, "id" | "quantity" | "stage">[], others: Pick<SavReturnFile, "id" | "lineIds" | "localStatus" | "exchange">[] = []): ReturnCoverage {
  if (file.items.some((i) => !i.lineId)) return "UNKNOWN";
  const held = lines.filter((l) => l.stage !== "REMOVED");
  // The answer must not change when the file is refunded: its units are then off the order, what is left is kept.
  const refunded = Boolean(file.refund);
  if (held.length === 0) return refunded ? "WHOLE" : "UNKNOWN";
  const inFile = (lineId: string) => (refunded ? 0 : file.items.reduce((n, i) => (i.lineId === lineId ? n + i.quantity : n), 0));
  const rest = held.filter((l) => inFile(l.id) < l.quantity);
  if (rest.length === 0) return "WHOLE";
  if (rest.some((l) => l.stage !== "SHIPPED")) return "PARTIAL";
  const elsewhere = new Set(others.filter((o) => o.id !== file.id && !o.exchange && !NO_RETURN_STATUS.has(o.localStatus)).flatMap((o) => o.lineIds));
  return rest.every((l) => elsewhere.has(l.id)) ? "OTHER_RETURNS" : "PARTIAL";
}

/** A return whose parcel is back with us: in check, checked, refund under way or done. */
const PARCEL_BACK_STATUS = new Set(["inspecting", "inspected", "refunding", "completed"]);

/**
 * True when an EU withdrawal brings the whole order back and its parcel is with us: delivered in the EU, sent back
 * of the customer's own will (never an exchange, a defect or an undelivered parcel), nothing kept. The one case
 * where the standard delivery cost is refunded too: lib/sav/rules.ts then offers « Rembourser la livraison ».
 */
export function wholeOrderWithdrawn(order: Pick<SavOrder, "shippingCountry" | "lines">, files: SavReturnFile[]): boolean {
  if (!isEuCountry(order.shippingCountry)) return false;
  return files.some((f) => !f.exchange && !f.undeliverable && PARCEL_BACK_STATUS.has(f.localStatus) && isVoluntaryReturnReason(f.reasonCode) && returnCoverage(f, order.lines, files) === "WHOLE");
}

/** A parcel of ours that came back undelivered: a return file with no Shopify return behind it. */
export const isUndeliverableReturnRow = (row: Pick<ReturnRow, "externalReturnId" | "rawJson">): boolean => {
  const raw = obj(row.rawJson);
  return raw.kind === "UNDELIVERABLE" || String(row.externalReturnId ?? "").startsWith("undeliverable:");
};

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numericId = (gid: unknown) => String(gid ?? "").replace(/^gid:\/\/shopify\/\w+\//, "");
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
/** An ISO moment, or null when absent or unreadable. */
const isoOrNull = (v: unknown): string | null => {
  if (typeof v !== "string" || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function toReturnFile(row: ReturnRow, lines: SavLine[], fallbackCurrency = "CHF"): SavReturnFile {
  const raw = obj(row.rawJson);
  const rawItems: any[] = Array.isArray(raw.lineItems) ? raw.lineItems : [];
  const source =
    rawItems.length > 0
      ? rawItems.map((l) => ({ title: String(l?.title ?? "Article"), size: l?.variantTitle ? String(l.variantTitle) : null, sku: l?.sku ? String(l.sku) : null, quantity: Math.max(1, Math.floor(num(l?.quantity)) || 1), unitAmount: l?.unitAmount === null || l?.unitAmount === undefined ? null : num(l.unitAmount) }))
      : [{ title: String(row.productTitle ?? "Article"), size: null, sku: row.sku, quantity: Math.max(1, row.quantity ?? 1), unitAmount: row.quantity ? num(row.returnAmount) / Math.max(1, row.quantity) : num(row.returnAmount) }];

  const used = new Set<string>();
  const firstLineId = row.productId ? numericId(row.productId) : null;
  const legacyLineId = row.externalOrderLineId ? numericId(row.externalOrderLineId) : null;
  const articles = lines;
  const pick = (item: (typeof source)[number], index: number): SavLine | null => {
    const free = (l: SavLine) => !used.has(l.id);
    const sameSku = item.sku ? articles.filter((l) => free(l) && l.sku && norm(l.sku) === norm(item.sku)) : [];
    // One SKU may cover every size of the model: the size decides when the order holds several.
    const bySku = sameSku.find((l) => item.size !== null && norm(l.size) === norm(item.size)) ?? sameSku[0];
    if (bySku) return bySku;
    if (index === 0) {
      const byId = articles.find((l) => free(l) && (l.id === firstLineId || l.id === legacyLineId));
      if (byId) return byId;
    }
    const byName = articles.find((l) => free(l) && norm(l.title) === norm(item.title) && (item.size === null || norm(l.size) === norm(item.size)));
    if (byName) return byName;
    return source.length === 1 && articles.length === 1 && free(articles[0]) ? articles[0] : null;
  };

  const items: SavReturnItem[] = source.map((item, index) => {
    const line = pick(item, index);
    if (line) used.add(line.id);
    return {
      title: item.title,
      size: item.size ?? line?.size ?? null,
      sku: item.sku,
      quantity: line ? Math.min(item.quantity, Math.max(1, line.quantity)) : item.quantity,
      unitPrice: line ? line.unitPrice : (item.unitAmount ?? 0),
      lineId: line?.id ?? null,
      priceFromOrder: Boolean(line),
    };
  });
  const lineIds = [...new Set(items.map((i) => i.lineId).filter((id): id is string => Boolean(id)))];
  const delivered = lineIds
    .map((id) => lines.find((l) => l.id === id)?.deliveredAt ?? null)
    .filter((d): d is string => Boolean(d))
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());

  const inspection = obj(raw.opsInspection);
  const refund = obj(raw.opsRefund);
  const legacyCredit = obj(raw.storeCredit);
  const refundAmount = refund.amount ?? legacyCredit.amount;
  return {
    id: row.id,
    name: raw.return?.name ? String(raw.return.name) : null,
    status: raw.resent?.trackingNumber ? RESENT_WORD : (RETURN_WORDS[row.localStatus] ?? row.localStatus),
    localStatus: row.localStatus,
    createdAt: new Date(row.createdAt).toISOString(),
    requestedAt: isoOrNull(raw.return?.createdAt),
    label: row.returnLabelNumber,
    reasonCode: row.returnReasonCode,
    reasonLabel: row.returnReasonLabel,
    currency: String(row.currency || fallbackCurrency),
    items,
    lineIds,
    deliveredAt: delivered[0] ?? null,
    inspection: inspection.condition ? { condition: String(inspection.condition), restocked: inspection.restocked === true, note: inspection.note ? String(inspection.note) : null } : null,
    refund: refundAmount !== undefined && refundAmount !== null ? { method: String(refund.method ?? (legacyCredit.amount !== undefined ? "store_credit" : "original")), amount: num(refundAmount) } : null,
    undeliverable: isUndeliverableReturnRow(row),
    resent: raw.resent?.trackingNumber ? { trackingNumber: String(raw.resent.trackingNumber) } : null,
    creditBonus: obj(raw.form).storeCreditBonus !== false,
    exchange: exchangeFile(raw, row.localStatus, inspection.condition ? String(inspection.condition) : null),
  };
}

function exchangeFile(raw: Record<string, any>, localStatus: string, condition: string | null): SavReturnFile["exchange"] {
  const ex = exchangeOf(raw);
  if (!ex) return null;
  return {
    state: ex.state,
    word: exchangeWord(ex, { localStatus, inspectionCondition: condition }),
    sizes: ex.lines.map((l) => l.replacementTitle ?? l.replacementSku ?? "nouvelle taille"),
    forced: Boolean(ex.forcedBy),
  };
}
