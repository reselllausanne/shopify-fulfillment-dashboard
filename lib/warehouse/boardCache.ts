import { createHash } from "node:crypto";

/**
 * The shipping board is read by every packing and picking station (every 60 s, and on scans). Built once per
 * BOARD_TTL_MS and shared by every caller; any write that can change it (a book state, a reservation, a warehouse
 * gesture, a channel pass) starts a new generation, so the next read builds it again.
 *
 * Kept on globalThis: Next.js may load this module once per route bundle, and a write made through another route
 * (the order book's) must still reach the board's copy.
 */
export const BOARD_TTL_MS = 12_000;

type Entry<T> = { at: number; gen: number; fresh: boolean; value: Promise<T> };
type Store = { gen: number; entry: Entry<unknown> | null };

const g = globalThis as typeof globalThis & { __warehouseBoardCache?: Store };
const store = (): Store => (g.__warehouseBoardCache ??= { gen: 0, entry: null });

/** Something the board shows may have changed: the next read builds it again. */
export function invalidateShippingBoard(): void {
  const s = store();
  s.gen += 1;
  s.entry = null;
}

/**
 * One build shared by every caller for BOARD_TTL_MS (single flight: callers during a build wait for it).
 * `fresh` (a person asked for a channel pass) never takes a cached board, but shares a fresh build in flight.
 */
export function cachedBoard<T>(build: (fresh: boolean) => Promise<T>, opts: { fresh?: boolean; now?: number } = {}): Promise<T> {
  const s = store();
  const now = opts.now ?? Date.now();
  const fresh = Boolean(opts.fresh);
  const e = s.entry as Entry<T> | null;
  if (e && e.gen === s.gen && now - e.at < BOARD_TTL_MS && (!fresh || e.fresh)) return e.value;
  const gen = s.gen;
  const value = build(fresh);
  const entry: Entry<T> = { at: now, gen, fresh, value };
  s.entry = entry as Entry<unknown>;
  value.catch(() => {
    if (store().entry === entry) store().entry = null;
  });
  return value;
}

/** Short fingerprint of what a screen shows: unchanged fingerprint, nothing to send again. */
export function boardVersion(payload: unknown): string {
  return createHash("sha1").update(JSON.stringify(payload)).digest("base64url").slice(0, 16);
}

/** Tests only. */
export function resetShippingBoardCache(): void {
  const s = store();
  s.gen = 0;
  s.entry = null;
}
