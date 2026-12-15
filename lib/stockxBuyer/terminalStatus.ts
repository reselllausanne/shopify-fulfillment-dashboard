/**
 * One rule for "StockX no longer owes us this parcel": status contains CANCEL or REFUND
 * (CANCELLED, CANCELED, canceled_by_seller, REFUNDED, "Refund Issued", ...).
 *
 * `isTerminalStockxBuyStatus` is the in-memory rule; the Prisma fragments below are the same rule
 * for `where` clauses. Exact `in: ["CANCELLED","REFUNDED"]` lists missed spellings, and a bare
 * `NOT: { stockxStatus: { in: [...] } }` drops rows whose status is NULL (SQL three-valued logic),
 * so Galaxus DB_RECONCILE links with no status were never refreshed.
 *
 * No I/O.
 */
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/refundRelease";

export { isTerminalStockxBuyStatus };

const CANCEL = { stockxStatus: { contains: "CANCEL", mode: "insensitive" as const } };
const REFUND = { stockxStatus: { contains: "REFUND", mode: "insensitive" as const } };

type StatusExclusion =
  | typeof CANCEL
  | typeof REFUND
  | { stockxStatus: { in: string[] } }
  | { stockxStatus: { contains: string; mode: "insensitive" } };

/** Prisma `where` fragment: status is terminal (cancelled / refunded, any spelling). */
export function stockxStatusTerminalWhere() {
  return { OR: [CANCEL, REFUND] };
}

/**
 * Prisma `where` fragment: status is NOT terminal.
 *
 * `nullable` must say whether the column accepts NULL: GalaxusStockxMatch / DecathlonStockxMatch
 * `stockxStatus` is `String?` (add the NULL branch, otherwise those rows are never selected), but
 * OrderMatch `stockxStatus` is a required `String` and Prisma rejects a `null` filter on it.
 * `extraTerminal` adds exact statuses that also close a row (e.g. BUYER_RECEIVED, MANUAL);
 * `extraContains` adds spellings matched by a case-insensitive substring (e.g. "DELIVER").
 * Put the result under `AND: [...]` so it never collides with an `OR` already on the query.
 */
export function stockxStatusNotTerminalWhere(opts: {
  nullable: true;
  extraTerminal?: readonly string[];
  extraContains?: readonly string[];
}): { OR: Array<{ stockxStatus: null } | { NOT: StatusExclusion[] }> };
export function stockxStatusNotTerminalWhere(opts: {
  nullable: false;
  extraTerminal?: readonly string[];
  extraContains?: readonly string[];
}): { NOT: StatusExclusion[] };
export function stockxStatusNotTerminalWhere(opts: {
  nullable: boolean;
  extraTerminal?: readonly string[];
  extraContains?: readonly string[];
}) {
  const excluded: StatusExclusion[] = [];
  if (opts.extraTerminal?.length) excluded.push({ stockxStatus: { in: [...opts.extraTerminal] } });
  excluded.push(CANCEL, REFUND);
  for (const word of opts.extraContains ?? []) {
    excluded.push({ stockxStatus: { contains: word, mode: "insensitive" as const } });
  }
  return opts.nullable ? { OR: [{ stockxStatus: null }, { NOT: excluded }] } : { NOT: excluded };
}
