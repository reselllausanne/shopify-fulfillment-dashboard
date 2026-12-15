import { create } from "xmlbuilder2";
import { toGtin14 } from "@/galaxus/orders/gtinKey";

/**
 * The two openTRANS 2.1 cancellation documents Galaxus reads from us
 * (Partner Help Center, "Cancel Confirmation CANR" and "Supplier Cancel Notification EOLN", doc v5.4.0):
 *
 *   CANR  CANCELCONFIRMATION          our answer to a CANP: per item REQUESTACCEPTED true/false,
 *                                     RESPONSECOMMENT (≤ 100 chars) required when refused.
 *   EOLN  SUPPLIERCANCELNOTIFICATION  we cancel items we cannot deliver; Galaxus hides the product 7 days.
 *
 * Until 2026-12-15 both were emitted as ORDERRESPONSE documents, which Galaxus does not accept for these types.
 */

const OPENTRANS_NS = "http://www.opentrans.org/XMLSchema/2.1";
const BMECAT_NS = "http://www.bmecat.org/bmecat/2005";
const XSD_NS = "http://www.w3.org/2001/XMLSchema";
const XSI_NS = "http://www.w3.org/2001/XMLSchema-instance";

export const CANR_COMMENT_MAX = 100;

export type EdiCancelItem = {
  supplierPid: string | null;
  gtin: string | null;
  buyerPid?: string | null;
  quantity: number;
};

export type EdiCancelConfirmationItem = EdiCancelItem & {
  accepted: boolean;
  /** Required by Galaxus when accepted is false. */
  comment?: string | null;
};

export type EdiCancelConfirmationDocument = {
  orderId: string;
  date: Date;
  items: EdiCancelConfirmationItem[];
};

export type EdiSupplierCancelNotificationDocument = {
  orderId: string;
  date: Date;
  items: EdiCancelItem[];
};

/** Galaxus dates carry no zone suffix: 2017-06-25T16:57:33. */
function formatDateTime(value: Date): string {
  return value.toISOString().replace(/\.\d{3}Z$/, "");
}

function root(name: string) {
  return create({ version: "1.0", encoding: "UTF-8" }).ele(name, {
    "xmlns:xsd": XSD_NS,
    "xmlns:xsi": XSI_NS,
    xmlns: OPENTRANS_NS,
    version: "2.1",
  });
}

function addProductId(parent: any, item: EdiCancelItem) {
  const product = parent.ele("PRODUCT_ID");
  const supplierPid = String(item.supplierPid ?? "").trim();
  const gtin14 = toGtin14(item.gtin ?? null) ?? String(item.gtin ?? "").trim();
  const buyerPid = String(item.buyerPid ?? "").trim();
  if (supplierPid) product.ele("SUPPLIER_PID", { xmlns: BMECAT_NS }).txt(supplierPid);
  if (gtin14) product.ele("INTERNATIONAL_PID", { xmlns: BMECAT_NS }).txt(gtin14);
  if (buyerPid) product.ele("BUYER_PID", { xmlns: BMECAT_NS }).txt(buyerPid);
}

function wholeQuantity(value: number): string {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  return String(n);
}

export function clampComment(comment: string | null | undefined): string {
  return String(comment ?? "").replace(/\s+/g, " ").trim().slice(0, CANR_COMMENT_MAX);
}

export function buildCancelConfirmationXml(doc: EdiCancelConfirmationDocument): string {
  if (!doc.items.length) throw new Error("CANR without items");
  const xml = root("CANCELCONFIRMATION");
  const info = xml.ele("CANCELCONFIRMATION_HEADER").ele("CANCELCONFIRMATION_INFO");
  info.ele("ORDER_ID").txt(doc.orderId);
  info.ele("CANCELCONFIRMATION_DATE").txt(formatDateTime(doc.date));
  const list = xml.ele("CANCELCONFIRMATION_ITEM_LIST");
  for (const item of doc.items) {
    const node = list.ele("CANCELCONFIRMATION_ITEM");
    addProductId(node, item);
    node.ele("QUANTITY").txt(wholeQuantity(item.quantity));
    node.ele("REQUESTACCEPTED").txt(item.accepted ? "true" : "false");
    const comment = clampComment(item.comment);
    if (!item.accepted && !comment) throw new Error("CANR refusal without RESPONSECOMMENT");
    if (comment) node.ele("RESPONSECOMMENT").txt(comment);
  }
  return xml.end({ prettyPrint: true });
}

export function buildSupplierCancelNotificationXml(doc: EdiSupplierCancelNotificationDocument): string {
  if (!doc.items.length) throw new Error("EOLN without items");
  const xml = root("SUPPLIERCANCELNOTIFICATION");
  const info = xml.ele("SUPPLIERCANCELNOTIFICATION_HEADER").ele("SUPPLIERCANCELNOTIFICATION_INFO");
  info.ele("ORDER_ID").txt(doc.orderId);
  info.ele("SUPPLIERCANCELNOTIFICATION_DATE").txt(formatDateTime(doc.date));
  const list = xml.ele("SUPPLIERCANCELNOTIFICATION_ITEM_LIST");
  for (const item of doc.items) {
    const node = list.ele("SUPPLIERCANCELNOTIFICATION_ITEM");
    addProductId(node, item);
    node.ele("QUANTITY").txt(wholeQuantity(item.quantity));
  }
  return xml.end({ prettyPrint: true });
}
