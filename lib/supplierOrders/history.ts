import type { Prisma } from "@prisma/client";
import type { HistoryEntry } from "./types";

/** The history of a supplier order (JSON column), oldest first. Shared by the screens' writers and the reception. */

export function historyOf(raw: Prisma.JsonValue | null | undefined): HistoryEntry[] {
  return Array.isArray(raw) ? (raw as unknown as HistoryEntry[]) : [];
}

/** One pair counted at the warehouse reception (lib/supplierOrders/autoReceive.ts): one step per scanned pair. */
export const RECEIVE_AUTO = "RECEIVE_AUTO";

/** A pair counted at the reception whose scan was then cancelled at the warehouse: it no longer counts. */
export const RECEIVE_UNDONE = "RECEIVE_UNDONE";

const MAX_ENTRIES = 200;

/**
 * The history with one more step, 200 at most. Past that, the oldest automatic receptions make room first (each
 * scanned pair also keeps its own row in SupplierPurchaseOrderReceipt): who created, sent, paid or cancelled the
 * order stays, however many pairs a big order counts at the reception. The new step always stays.
 */
export function withEntry(raw: Prisma.JsonValue, entry: HistoryEntry): Prisma.InputJsonValue {
  const all = [...historyOf(raw), entry];
  let excess = all.length - MAX_ENTRIES;
  const kept: HistoryEntry[] = [];
  all.forEach((e, i) => {
    if (excess > 0 && i < all.length - 1 && e?.action === RECEIVE_AUTO) {
      excess -= 1;
      return;
    }
    kept.push(e);
  });
  return kept.slice(-MAX_ENTRIES) as unknown as Prisma.InputJsonValue;
}

export const entry = (now: Date, by: string | null, action: string, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ at: now.toISOString(), by, action, ...extra });
