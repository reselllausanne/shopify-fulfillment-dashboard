import { XMLParser } from "fast-xml-parser";
import { sameGtinKey } from "@/galaxus/orders/gtinKey";

/**
 * A Galaxus cancel request (CANP, openTRANS CANCELREQUEST) and the answer we give (CANR).
 * Pure: parsing and the decision. The database and the SFTP are in cancelRequests.ts.
 *
 * Théo's rule (2026-12-15): a position already bought at the supplier, or already shipped, is refused;
 * anything not bought yet is accepted and closed on our side, so the buyer never buys it.
 */

export type CancelRequestItem = {
  lineItemId: number | null;
  supplierPid: string | null;
  gtin: string | null;
  buyerPid: string | null;
  quantity: number;
};

export type CancelRequest = {
  orderId: string;
  requestDate: string | null;
  /** ISO 639-2 as Galaxus sends it: ger, fre, ita, eng. Drives the wording of RESPONSECOMMENT. */
  language: string | null;
  items: CancelRequestItem[];
};

// parseTagValue false: a GTIN-14 keeps its leading zeros, an order id stays a string.
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", removeNSPrefix: true, parseTagValue: false });

function text(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "object") {
    const v = (value as Record<string, unknown>)["#text"];
    return v == null ? null : String(v).trim() || null;
  }
  const s = String(value).trim();
  return s || null;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function pidOfType(product: any, name: string): string | null {
  const nodes = asArray(product?.[name]);
  for (const n of nodes) {
    const t = text(n);
    if (t) return t;
  }
  return null;
}

export function parseCancelRequestFromXml(xml: string, fallbackOrderId: string): CancelRequest {
  const data = parser.parse(xml) as any;
  const root = data?.CANCELREQUEST ?? data;
  const info = root?.CANCELREQUEST_HEADER?.CANCELREQUEST_INFO ?? {};
  const orderId = text(info?.ORDER_ID) ?? fallbackOrderId;
  const items: CancelRequestItem[] = [];
  for (const list of asArray(root?.CANCELREQUEST_ITEM_LIST)) {
    for (const item of asArray((list as any)?.CANCELREQUEST_ITEM)) {
      const product = (item as any)?.PRODUCT_ID ?? {};
      const qty = Number(text((item as any)?.QUANTITY) ?? "0");
      const lineItemId = Number(text((item as any)?.LINE_ITEM_ID) ?? "");
      items.push({
        lineItemId: Number.isFinite(lineItemId) && lineItemId > 0 ? lineItemId : null,
        supplierPid: pidOfType(product, "SUPPLIER_PID"),
        gtin: pidOfType(product, "INTERNATIONAL_PID"),
        buyerPid: pidOfType(product, "BUYER_PID"),
        quantity: Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 0,
      });
    }
  }
  return { orderId, requestDate: text(info?.CANCELREQUEST_DATE), language: text(info?.LANGUAGE)?.toLowerCase() ?? null, items };
}

// ───────────────────────────── The decision ─────────────────────────────

export type CancelLineFacts = {
  id: string;
  lineNumber: number;
  supplierPid: string | null;
  providerKey: string | null;
  gtin: string | null;
  quantity: number;
  closedAt: Date | null;
  /** Units a live supplier purchase (StockX or another site) is already paying for. */
  boughtUnits: number;
  /** Units already in a shipment or marked shipped. */
  shippedUnits: number;
};

export type CancelDecision = {
  lineId: string | null;
  item: CancelRequestItem;
  accepted: boolean;
  quantity: number;
  comment: string | null;
  /** What to write on our side once the answer is uploaded. */
  action: "close_line" | "reduce_line" | "none";
  why: "not_bought" | "already_closed" | "bought" | "shipped" | "unknown_position";
};

const WORDS: Record<string, { bought: string; shipped: string; unknown: string }> = {
  ger: { bought: "Bereits beim Lieferanten bestellt", shipped: "Bereits versendet", unknown: "Position unbekannt" },
  fre: { bought: "Déjà commandé chez le fournisseur", shipped: "Déjà expédié", unknown: "Position inconnue" },
  ita: { bought: "Già ordinato presso il fornitore", shipped: "Già spedito", unknown: "Posizione sconosciuta" },
  eng: { bought: "Already ordered from the supplier", shipped: "Already shipped", unknown: "Unknown position" },
};

export function refusalWords(language: string | null | undefined) {
  return WORDS[String(language ?? "").toLowerCase()] ?? WORDS.ger;
}

function samePid(a: string | null, b: string | null): boolean {
  const x = String(a ?? "").trim().toUpperCase();
  const y = String(b ?? "").trim().toUpperCase();
  return Boolean(x) && x === y;
}

/** The line a requested item names: supplier key first, then GTIN, then the line number. */
export function matchLine(item: CancelRequestItem, lines: CancelLineFacts[]): CancelLineFacts | null {
  const byPid = lines.find((l) => samePid(l.supplierPid, item.supplierPid) || samePid(l.providerKey, item.supplierPid));
  if (byPid) return byPid;
  if (item.gtin) {
    const byGtin = lines.filter((l) => l.gtin && sameGtinKey(l.gtin, item.gtin as string));
    if (byGtin.length === 1) return byGtin[0];
    if (byGtin.length > 1 && item.lineItemId != null) return byGtin.find((l) => l.lineNumber === item.lineItemId) ?? byGtin[0];
    if (byGtin.length > 1) return byGtin[0];
  }
  if (item.lineItemId != null) return lines.find((l) => l.lineNumber === item.lineItemId) ?? null;
  return null;
}

export function decideCancelRequest(request: CancelRequest, lines: CancelLineFacts[]): CancelDecision[] {
  const words = refusalWords(request.language);
  return request.items.map((item): CancelDecision => {
    const line = matchLine(item, lines);
    if (!line) return { lineId: null, item, accepted: false, quantity: item.quantity, comment: words.unknown, action: "none", why: "unknown_position" };
    const requested = item.quantity > 0 ? item.quantity : line.quantity;
    if (line.shippedUnits > 0) return { lineId: line.id, item, accepted: false, quantity: requested, comment: words.shipped, action: "none", why: "shipped" };
    if (line.boughtUnits > 0) return { lineId: line.id, item, accepted: false, quantity: requested, comment: words.bought, action: "none", why: "bought" };
    if (line.closedAt) return { lineId: line.id, item, accepted: true, quantity: Math.min(requested, line.quantity), comment: null, action: "none", why: "already_closed" };
    const quantity = Math.min(requested, line.quantity);
    return { lineId: line.id, item, accepted: true, quantity, comment: null, action: quantity >= line.quantity ? "close_line" : "reduce_line", why: "not_bought" };
  });
}
