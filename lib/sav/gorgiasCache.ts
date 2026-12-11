/**
 * A short memory of what Gorgias answered to reads, in this server process. Gorgias allows about 40 calls per
 * 20 seconds for one API key, and the SAV screens ask the same things again and again: every open tab of /sav and
 * /sav/taches refreshes each minute, and the Gorgias links of the tasks cost two calls per customer.
 *
 * - By request: one entry per account and API path (with its query), so two tabs share one answer.
 * - At most `ttlMs` old (60 s); a read may ask for fresher (one ticket: 30 s; « Actualiser »: none older than now).
 * - The same read asked twice at the same time makes one call.
 * - Only answers that worked are kept: an error (429, timeout, refusal) is asked again the next time.
 * - Everything is forgotten after any write through the app (a note, a reply), so it shows at once.
 * - An answer is shared between readers: read it, never change it.
 *
 * Only the screens' reads go through it (lists, searches, the ticket on screen). The re-read made at the click of a
 * note or a reply never does: it must see the ticket as it is.
 */

export type GorgiasReadCache = {
  /** The answer kept for `key` when younger than `maxAgeMs`, else `load()` (shared while it runs), kept if it worked. */
  read<T extends { ok: boolean }>(key: string, load: () => Promise<T>, maxAgeMs?: number): Promise<T>;
  /** Forget every answer (after a write). */
  clear(): void;
  /** Answers held, calls under way included. */
  readonly size: number;
};

export const GORGIAS_READ_TTL_MS = 60_000;
const MAX_ENTRIES = 100;

export function createGorgiasReadCache(opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}): GorgiasReadCache {
  const ttlMs = opts.ttlMs ?? GORGIAS_READ_TTL_MS;
  const maxEntries = Math.max(1, opts.maxEntries ?? MAX_ENTRIES);
  const now = opts.now ?? Date.now;
  /** `at`: when the answer came; null while the call is under way. */
  type Entry = { answer: Promise<{ ok: boolean }>; at: number | null };
  const entries = new Map<string, Entry>();

  const prune = (t: number) => {
    for (const [key, e] of entries) if (e.at !== null && t - e.at >= ttlMs) entries.delete(key);
    // Still too many: the oldest go first (a Map keeps the order of arrival).
    for (const key of entries.keys()) {
      if (entries.size <= maxEntries) break;
      entries.delete(key);
    }
  };

  return {
    read<T extends { ok: boolean }>(key: string, load: () => Promise<T>, maxAgeMs: number = ttlMs): Promise<T> {
      const t = now();
      const kept = entries.get(key);
      if (kept && (kept.at === null || t - kept.at < Math.min(maxAgeMs, ttlMs))) return kept.answer as Promise<T>;
      entries.delete(key);
      const entry: Entry = { answer: load(), at: null };
      entries.set(key, entry);
      entry.answer.then(
        (res) => {
          // Forgotten while under way (a write happened): the answer may predate it, it is not kept.
          if (entries.get(key) !== entry) return;
          if (res.ok) entry.at = now();
          else entries.delete(key);
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        }
      );
      prune(t);
      return entry.answer as Promise<T>;
    },
    clear: () => entries.clear(),
    get size() {
      return entries.size;
    },
  };
}

/** The one memory of this server process, shared by every screen (on globalThis: one copy even if the module loads twice). */
const holder = globalThis as typeof globalThis & { __savGorgiasReadCache?: GorgiasReadCache };
export const gorgiasReadCache: GorgiasReadCache = (holder.__savGorgiasReadCache ??= createGorgiasReadCache());
