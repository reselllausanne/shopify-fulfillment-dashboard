/**
 * When the GOAT worker reads what (scripts/workers/goatPricesWorker.ts). Pure.
 *
 * pckt refreshes its GOAT lists once a day: Hong Kong about 01:40 UTC, the United States about 05:20 UTC (seen
 * 2026-12-28). A size we sell from GOAT is read every day after that; a product GOAT does not win is read every third day.
 */
export const LISTS_READY_UTC_HOUR = 6;
export const IDLE_READ_DAYS = 3;

/** The last time the lists were complete. */
export function lastListsReady(now: Date): Date {
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), LISTS_READY_UTC_HOUR));
  return at.getTime() <= now.getTime() ? at : new Date(at.getTime() - 86_400_000);
}

/** A product read before this is read again: `inUse` = a size of it is on sale from GOAT. */
export function readAgainBefore(now: Date, inUse: boolean): Date {
  const ready = lastListsReady(now).getTime();
  return new Date(inUse ? ready : ready - (IDLE_READ_DAYS - 1) * 86_400_000);
}
