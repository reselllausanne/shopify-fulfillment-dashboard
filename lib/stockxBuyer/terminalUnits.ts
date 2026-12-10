/**
 * A StockX buy that turns CANCELLED / REFUNDED must also close its StxPurchaseUnit.
 * Left alive, the unit keeps the Galaxus line counted as "bought, waiting for tracking"
 * (25 of 26 terminal matches still had cancelledAt null on 2026-12-10).
 *
 * Only Galaxus has purchase units. Units are keyed by the StockX buy (stockxOrderId is unique,
 * stockxOrderNumber is stored too), never by the Galaxus order id: a match stores GalaxusOrder.id
 * while a unit stores the Galaxus order reference, so the buy is the only safe join.
 * Local DB write only: no channel call.
 */
import { prisma } from "@/app/lib/prisma";
import { isTerminalStockxBuyStatus } from "@/lib/stockxBuyer/refundRelease";

type Ref = string | null | undefined;

function clean(values: ReadonlyArray<Ref> | undefined, upper = false): string[] {
  const out = new Set<string>();
  for (const raw of values ?? []) {
    const v = String(raw ?? "").trim();
    if (!v) continue;
    out.add(v);
    if (upper) out.add(v.toUpperCase());
  }
  return [...out];
}

/** Prisma where for the still-alive units of these buys; null when there is nothing to look up. */
export function aliveUnitsOfBuysWhere(buys: { stockxOrderNumbers?: ReadonlyArray<Ref>; stockxOrderIds?: ReadonlyArray<Ref> }) {
  const numbers = clean(buys.stockxOrderNumbers, true);
  const ids = clean(buys.stockxOrderIds);
  const or: Array<Record<string, unknown>> = [];
  if (ids.length) or.push({ stockxOrderId: { in: ids } });
  if (numbers.length) or.push({ stockxOrderNumber: { in: numbers } });
  if (!or.length) return null;
  return { cancelledAt: null, OR: or };
}

export function terminalUnitReason(status: string | null | undefined): string {
  return `stockx_${String(status ?? "terminal").trim().toLowerCase().replace(/\s+/g, "_")}`.slice(0, 80);
}

/**
 * Close the alive units of these buys. No-op unless `status` is terminal. Idempotent (alive units only).
 * Throws on DB errors: writers use `closeStxUnitsQuiet`, the backfill script wants the error.
 */
export async function closeStxUnitsForTerminalBuys(args: {
  status: string | null | undefined;
  stockxOrderNumbers?: ReadonlyArray<Ref>;
  stockxOrderIds?: ReadonlyArray<Ref>;
}): Promise<number> {
  if (!isTerminalStockxBuyStatus(args.status)) return 0;
  const where = aliveUnitsOfBuysWhere(args);
  if (!where) return 0;
  const res = await (prisma as any).stxPurchaseUnit.updateMany({
    where,
    data: { cancelledAt: new Date(), cancelledReason: terminalUnitReason(args.status) },
  });
  return Number(res?.count ?? 0);
}

/** Same, but a failure is logged and never blocks the status write that triggered it. */
export async function closeStxUnitsQuiet(args: Parameters<typeof closeStxUnitsForTerminalBuys>[0]): Promise<number> {
  try {
    return await closeStxUnitsForTerminalBuys(args);
  } catch (err: any) {
    console.warn("[STOCKX][TERMINAL_UNITS] close failed:", err?.message ?? err);
    return 0;
  }
}
