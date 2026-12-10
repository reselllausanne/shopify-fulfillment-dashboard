/**
 * In-process memo for expensive read-only loaders that every feed upload repeats
 * (60 % of uploads start within 10 minutes of the previous one, in the same worker).
 * Concurrent callers share the in-flight load; a failed load is never cached.
 * ttlMs <= 0 disables the memo (always loads).
 */
export function memoizeAsyncWithTtl<T>(
  load: () => Promise<T>,
  ttlMs: () => number,
  now: () => number = Date.now
): { get: () => Promise<T>; reset: () => void } {
  let cached: { value: T; at: number } | null = null;
  let inFlight: Promise<T> | null = null;

  return {
    get() {
      const ttl = ttlMs();
      if (!(ttl > 0)) return load();
      if (cached && now() - cached.at < ttl) return Promise.resolve(cached.value);
      if (inFlight) return inFlight;
      const started = load()
        .then((value) => {
          cached = { value, at: now() };
          return value;
        })
        .finally(() => {
          inFlight = null;
        });
      inFlight = started;
      return started;
    },
    reset() {
      cached = null;
      inFlight = null;
    },
  };
}

/** Shared TTL for the feed-upload safety-net key sets (default 10 min, 0 = off). */
export function feedGateKeysCacheMs(): number {
  const raw = Number(process.env.GALAXUS_FEED_GATE_KEYS_CACHE_MS ?? "");
  return Number.isFinite(raw) && raw >= 0 ? raw : 10 * 60 * 1000;
}
