/**
 * Price-wave backlog of the pckt worker. A wave names 6k–28k products every ~2 h while
 * one tick refreshes at most `cap`; what does not fit is carried to the next ticks
 * instead of being dropped.
 */
export type PriceRefreshPlan = {
  /** Ids to refresh this tick: newest wave first, then the oldest carried-over ids. */
  take: string[];
  /** Ids left for later ticks, newest first, at most `backlogMax`. */
  backlog: string[];
  /** Ids beyond `backlogMax`, left to the sweep. */
  dropped: number;
};

export function planPriceRefresh(wave: string[], backlog: string[], cap: number, backlogMax: number): PriceRefreshPlan {
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const id of [...wave, ...backlog]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    queue.push(id);
  }
  const take = queue.slice(0, Math.max(0, cap));
  const rest = queue.slice(take.length);
  const kept = rest.slice(0, Math.max(0, backlogMax));
  return { take, backlog: kept, dropped: rest.length - kept.length };
}
