/**
 * Price-wave backlog of the pckt worker. A wave names 6k–28k products every ~2 h while
 * one tick refreshes at most `cap`; what does not fit is carried to the next ticks
 * instead of being dropped.
 *
 * First named, first read. The newest wave used to go ahead, so the oldest products waited
 * behind every later wave: on 2026-12-30, 16,071 were waiting, some since the wave of 6 h before,
 * and 17 % of the sizes we held did not say what StockX said.
 */
export type PriceRefreshPlan = {
  /** Ids to refresh this tick: those waiting first, then the new wave. */
  take: string[];
  /** Ids left for later ticks, longest wait first, at most `backlogMax`. */
  backlog: string[];
  /** Ids beyond `backlogMax`, left to the sweep. */
  dropped: number;
};

export function planPriceRefresh(wave: string[], backlog: string[], cap: number, backlogMax: number): PriceRefreshPlan {
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const id of [...backlog, ...wave]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    queue.push(id);
  }
  const take = queue.slice(0, Math.max(0, cap));
  const rest = queue.slice(take.length);
  const kept = rest.slice(0, Math.max(0, backlogMax));
  return { take, backlog: kept, dropped: rest.length - kept.length };
}

/**
 * How many products the safety sweep may read this tick. While named changes wait, it only keeps moving: it took two
 * fifths of every tick, for products that mostly had not changed.
 */
export function sweepShare(waiting: number, perTick: number): number {
  return waiting > 0 ? Math.min(perTick, Math.max(20, Math.floor(perTick / 10))) : perTick;
}
