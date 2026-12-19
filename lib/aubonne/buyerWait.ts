/**
 * When a sold pair is on the shelf at the Aubonne Nike store, the auto buyer waits a few days
 * before buying it on StockX, so someone can go and get it there for less (decided 2026-12-11).
 * « À traiter » shows the same date.
 */
import { prisma } from "@/app/lib/prisma";
import { gtinLeadingZeroVariants, stripGtinLeadingZeros } from "@/lib/aubonne/gtinLeadingZeros";
import { pendingWaitUntil, readShelfChecks, type ShelfChecks } from "@/lib/aubonne/shelfStore";

const DAY_MS = 86_400_000;
/** StockX still needs this long after the wait to deliver in time. */
const MIN_DAYS_AFTER_WAIT = 10;
/** The Nike scan is daily for most styles, weekly for the old numeric codes. */
const SHELF_MAX_AGE_DAYS = 8;

/** STOCKX_BUYER_AUBONNE_WAIT_DAYS, default 3. 0 turns the wait off. */
export function aubonneWaitDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.STOCKX_BUYER_AUBONNE_WAIT_DAYS ?? 3);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export type WaitInput = {
  orderedAt: Date | number | string;
  express?: boolean | null;
  /** Latest delivery date, when the channel gives one. */
  deadline?: Date | string | null;
  /** Galaxus line: its shelf check, when one is open. */
  lineId?: string | null;
};

/** Pure: until when the buyer leaves the order alone, if the pair is at Aubonne. Null: it buys as usual. */
export function aubonneWaitUntil(order: WaitInput, now = Date.now(), days = aubonneWaitDays()): Date | null {
  if (!days || order.express) return null;
  const until = new Date(order.orderedAt).getTime() + days * DAY_MS;
  if (!(until > now)) return null;
  if (order.deadline && new Date(order.deadline).getTime() - until < MIN_DAYS_AFTER_WAIT * DAY_MS) return null;
  return new Date(until);
}

/** Pure: is the store check recent enough to make the buyer wait on it? */
export function shelfSeenRecently(checkedAt: Date | string, now = Date.now()): boolean {
  return now - new Date(checkedAt).getTime() <= SHELF_MAX_AGE_DAYS * DAY_MS;
}

/** The GTINs (stripped) that are on the Aubonne shelf now. Empty on a failed lookup. */
export async function shelfSetFor(gtinsIn: Iterable<string | null | undefined>, log: (msg: string) => void = () => undefined): Promise<Set<string>> {
  const gtins = gtinLeadingZeroVariants([...gtinsIn].map((g) => g ?? ""));
  const shelf = new Set<string>();
  if (!gtins.length) return shelf;
  try {
    const rows = await prisma.aubonneStoreStock.findMany({
      where: {
        gtin: { in: gtins },
        level: { notIn: ["OOS", ""] },
        lastCheckedAt: { gte: new Date(Date.now() - SHELF_MAX_AGE_DAYS * DAY_MS) },
      },
      select: { gtin: true },
    });
    for (const r of rows) shelf.add(stripGtinLeadingZeros(r.gtin));
  } catch (e) {
    log(`aubonne shelf lookup failed: ${(e as Error).message}`);
  }
  return shelf;
}

/**
 * For a buy queue: returns a function giving, per entry, the date it waits until (or null).
 * A Galaxus line with a shelf check waits for the answer (see shelfStore). Other shelf pairs wait
 * the fixed days. A failed stock lookup makes nothing wait: an order must never get stuck on it.
 */
export async function aubonneWaitCheck<T extends WaitInput & { gtin?: string | null }>(
  entries: readonly T[],
  log: (msg: string) => void = () => undefined,
  checks?: ShelfChecks
): Promise<(entry: T) => Date | null> {
  const shelf = await shelfSetFor(entries.filter((e) => aubonneWaitUntil(e)).map((e) => e.gtin), log);
  const book = checks ?? (await readShelfChecks());
  return (entry) => {
    if (entry.lineId && book[entry.lineId] && !entry.express) return pendingWaitUntil(book[entry.lineId]);
    return shelf.has(stripGtinLeadingZeros(entry.gtin ?? "")) ? aubonneWaitUntil(entry) : null;
  };
}
