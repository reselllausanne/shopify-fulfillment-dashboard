/** After this many consecutive hard failures, the other queue gets the rest of the run. */
export const QUEUE_YIELD_AFTER = 3;

/** Known margin, rupture, or not-StockX: skip the page, try again after 3 h. */
export const REFUSAL_RECHECK_MS = 3 * 3600_000;

/** Gap only after a line that opened a StockX page. DB refusals go straight on. */
export function galaxusNeedsCheckoutGap(status: string | null | undefined): boolean {
  return status === "bought" || status === "no_sellers" || status === "needs_review" || status === "parked";
}

export function nextFailStreak(streak: number, outcome: "fail" | "success" | "ignore"): number {
  if (outcome === "fail") return streak + 1;
  if (outcome === "success") return 0;
  return streak;
}

export function shouldYieldQueue(streak: number, limit = QUEUE_YIELD_AFTER): boolean {
  return streak >= limit;
}

/** Shopify checkout result → streak bucket. Skips and holds do not count. */
export function shopifyResultStreakOutcome(result: {
  kind?: string;
  reason?: string | null;
  stockxOrderNumber?: string | null;
}): "fail" | "success" | "ignore" {
  if (result.kind === "easy_buy" && result.stockxOrderNumber) return "success";
  if (result.kind === "needs_human" && (result.reason === "bot_fail" || result.reason === "currency_eur")) return "fail";
  if (result.kind === "aborted") return "fail";
  return "ignore";
}

/**
 * Galaxus night-state → streak bucket.
 * A margin refusal is not a broken checkout: it must not yield the queue
 * after three losses and starve the lines behind it.
 */
export function galaxusStateStreakOutcome(status: string | null | undefined): "fail" | "success" | "ignore" {
  if (status === "bought") return "success";
  if (status == null || status === "too_expensive" || status === "not_stockx" || status === "done") return "ignore";
  return "fail";
}

/** Stable: priority keys (just released refunds) stay in front, the rest keep their order. */
export function orderReleasedFirst<T>(items: T[], priority: readonly string[], keyOf: (item: T) => string): T[] {
  const rank = new Map(priority.map((k, i) => [k, i]));
  return items
    .map((item, i) => ({ item, i, p: rank.has(keyOf(item)) ? (rank.get(keyOf(item)) as number) : Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map((x) => x.item);
}

export function addPriority(existing: readonly string[], added: readonly string[], max = 200): string[] {
  const out = [...existing];
  for (const k of added) {
    if (!k || out.includes(k)) continue;
    out.push(k);
  }
  return out.slice(-max);
}

export function dropPriority(existing: readonly string[], key: string): string[] {
  return existing.filter((k) => k !== key);
}

/** Forced (line-override) pairs: oldest order first, then unit index. Stable for ties. */
export function orderForcedPairs<T extends { orderDate: Date; unitIndex: number }>(pairs: readonly T[]): T[] {
  return pairs
    .map((p, i) => ({ p, i }))
    .sort(
      (a, b) =>
        new Date(a.p.orderDate).getTime() - new Date(b.p.orderDate).getTime() ||
        a.i - b.i
    )
    .map((x) => x.p);
}
