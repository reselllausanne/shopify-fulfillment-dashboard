/**
 * Deterministic stratified sample for `market-gap:plan --limit`. Pure.
 *
 * Offers with history (spend, clicks or conversions in the window) carry the spend split,
 * so they are taken first, all of them when they fit. The rest of the budget is a hash
 * sample of offers without history. Each kept offer gets the weight of its stratum
 * (population / kept), so counts scale back to the whole universe.
 */
import { createHash } from "node:crypto";

export type SampleResult = {
  keep: Map<string, number>;
  active: { population: number; kept: number };
  idle: { population: number; kept: number };
  sampled: boolean;
};

function hashKey(id: string): string {
  return createHash("sha1").update(id).digest("hex");
}

function pick(ids: string[], k: number): string[] {
  if (k >= ids.length) return ids;
  if (k <= 0) return [];
  return ids
    .map((id) => [hashKey(id), id] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, k)
    .map(([, id]) => id);
}

export function stratifiedSample(activeIds: string[], idleIds: string[], limit: number | null): SampleResult {
  const active = [...new Set(activeIds)].sort();
  const activeSet = new Set(active);
  const idle = [...new Set(idleIds)].filter((id) => !activeSet.has(id)).sort();
  const total = active.length + idle.length;
  const keep = new Map<string, number>();
  if (limit == null || limit >= total) {
    for (const id of active) keep.set(id, 1);
    for (const id of idle) keep.set(id, 1);
    return {
      keep,
      active: { population: active.length, kept: active.length },
      idle: { population: idle.length, kept: idle.length },
      sampled: false,
    };
  }
  const keptActive = pick(active, limit);
  const keptIdle = pick(idle, limit - keptActive.length);
  const wActive = keptActive.length ? active.length / keptActive.length : 0;
  const wIdle = keptIdle.length ? idle.length / keptIdle.length : 0;
  for (const id of keptActive) keep.set(id, wActive);
  for (const id of keptIdle) keep.set(id, wIdle);
  return {
    keep,
    active: { population: active.length, kept: keptActive.length },
    idle: { population: idle.length, kept: keptIdle.length },
    sampled: true,
  };
}
