/**
 * Supplier purchase orders (commandes fournisseur): what we order by hand from a supplier outside the channels,
 * the supplier in China on WhatsApp first. Pure constants, shared by the server and the screens.
 *
 * The app never sends an order: it writes the message, a person pastes it into WhatsApp (or opens the wa.me link)
 * and sends it herself. The order is then followed step by step until its pairs are here.
 */

export const SUPPLIER_CHANNELS = ["WHATSAPP", "WEB", "EMAIL", "CSV"] as const;
export type SupplierChannel = (typeof SUPPLIER_CHANNELS)[number];

export const SUPPLIER_CHANNEL_LABEL: Record<SupplierChannel, string> = {
  WHATSAPP: "WhatsApp",
  WEB: "Site web",
  EMAIL: "E-mail",
  CSV: "Fichier CSV",
};

export const CURRENCIES = ["CHF", "EUR", "USD", "CNY"] as const;
export type Currency = (typeof CURRENCIES)[number];

/**
 * The life of one supplier order.
 *
 *   DRAFT      being written: lines can be added, changed, removed; nothing is ordered yet
 *   ORDERED    sent to the supplier (by a person): its pairs are bought, the order book says so
 *   PAID       paid to the supplier
 *   SHIPPED    the supplier sent the parcel (tracking number when it gives one)
 *   RECEIVED   every line still expected is here
 *   CANCELLED  will not come; the pairs it bought for customer orders are to buy again
 */
export const PO_STATUSES = ["DRAFT", "ORDERED", "PAID", "SHIPPED", "RECEIVED", "CANCELLED"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const PO_STATUS_LABEL: Record<PoStatus, string> = {
  DRAFT: "Brouillon",
  ORDERED: "Commandée",
  PAID: "Payée",
  SHIPPED: "Expédiée",
  RECEIVED: "Reçue",
  CANCELLED: "Annulée",
};

/** Ordered and not settled: pairs are on their way, the order still asks for attention. */
export const PO_ACTIVE: readonly PoStatus[] = ["ORDERED", "PAID", "SHIPPED"];

export const LINE_STATUSES = ["OPEN", "RECEIVED", "CANCELLED"] as const;
export type LineStatus = (typeof LINE_STATUSES)[number];

export const LINE_STATUS_LABEL: Record<LineStatus, string> = {
  OPEN: "À recevoir",
  RECEIVED: "Reçue",
  CANCELLED: "Annulée",
};

/** One step written in the order's history. */
export type HistoryEntry = { at: string; by: string | null; action: string; from?: PoStatus | null; to?: PoStatus | null; note?: string | null };

export function isPoStatus(value: unknown): value is PoStatus {
  return typeof value === "string" && (PO_STATUSES as readonly string[]).includes(value);
}

export function isSupplierChannel(value: unknown): value is SupplierChannel {
  return typeof value === "string" && (SUPPLIER_CHANNELS as readonly string[]).includes(value);
}

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && (CURRENCIES as readonly string[]).includes(value);
}
