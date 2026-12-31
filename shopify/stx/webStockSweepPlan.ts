/**
 * How many Website-stock zeroings the nightly verify sends in one pass.
 *
 * The sweep zeroes sizes still sellable on the site whose StockX rows are all sold out. It used to
 * skip everything once the list passed a fixed cap (5 000): from mid-December the backlog grew past
 * it, so nothing was removed at all and 11 400 sold-out sizes stayed on sale (checked 2026-12-26,
 * 20 of 20 sampled sizes had no seller on StockX).
 *
 * Now the sweep never stalls:
 * - a list that is a big share of the catalogue means a broken query or a StockX feed outage
 *   (every row at 0): nothing is sent, the log says so;
 * - otherwise at most `max` sizes are sent, the rest goes out the next night.
 */
export type WebStockSweepPlan = {
  /** Sizes to zero in this pass. */
  send: number;
  /** Left for the next pass (per-pass cap). */
  deferred: number;
  /** True when the list looks like a broken query: nothing is sent. */
  blocked: boolean;
};

export function planWebStockSweep(input: {
  drop: number;
  candidates: number;
  max: number;
  maxShare: number;
}): WebStockSweepPlan {
  const drop = Math.max(0, Math.floor(input.drop));
  const max = Math.max(0, Math.floor(input.max));
  if (drop === 0) return { send: 0, deferred: 0, blocked: false };
  // Up to the per-pass cap the list is always trusted (the old behaviour).
  if (drop <= max) return { send: drop, deferred: 0, blocked: false };
  const shareCap = Math.floor(Math.max(0, input.candidates) * Math.max(0, input.maxShare));
  if (drop > shareCap) return { send: 0, deferred: 0, blocked: true };
  return { send: max, deferred: drop - max, blocked: false };
}
