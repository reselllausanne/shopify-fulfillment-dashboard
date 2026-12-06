/**
 * pckt.sh change feed (`GET /v1/changes`): pages are newest-first, 5 000 entries each,
 * `response.cursor` = oldest entry of the page. We walk back until we meet the
 * timestamp of the last entry already processed.
 *
 * CH prices arrive in waves every ~2h (xx:00); a wave is 5k–30k products.
 */
import { pcktClient, type PcktClient } from "./client";
import type { PcktChangeEntry, PcktChangeSource } from "./types";

export type ChangesSince = {
  /** Distinct product ids newer than `since`, newest first. */
  ids: string[];
  /** Entries by type (NEW / UPDATE). */
  newIds: string[];
  /** Timestamp of the newest entry seen (next `since`); unchanged when nothing was new. */
  newestCursor: string | null;
  pages: number;
  /** Stopped at `maxPages` before reaching `since`: older changes are left for the sweep. */
  truncated: boolean;
};

export async function readChangesSince(
  source: PcktChangeSource,
  since: string | null,
  options: { market?: string; maxPages?: number; client?: PcktClient } = {}
): Promise<ChangesSince> {
  const client = options.client ?? pcktClient();
  const maxPages = Math.max(1, options.maxPages ?? 20);
  const seen = new Set<string>();
  const ids: string[] = [];
  const newIds: string[] = [];
  let newest: string | null = since;
  let cursor: string | null = null;
  let pages = 0;
  let truncated = false;

  for (;;) {
    const page = await client.getChanges(source, { cursor, market: options.market });
    pages += 1;
    const logs: PcktChangeEntry[] = Array.isArray(page?.logs) ? page.logs : [];
    if (logs.length === 0) break;

    let reachedSince = false;
    for (const entry of logs) {
      const at = String(entry?.cursor ?? "");
      if (since && at <= since) {
        reachedSince = true;
        break;
      }
      if (!newest || at > newest) newest = at;
      const id = String(entry?.product_id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (String(entry?.type ?? "").endsWith("_NEW")) newIds.push(id);
    }
    if (reachedSince) break;
    // First run without a cursor: one page of history is enough, the sweep covers the rest.
    if (!since) break;
    const next = page?.cursor ?? null;
    if (!next || next === cursor) break;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    cursor = next;
  }

  return { ids, newIds, newestCursor: newest, pages, truncated };
}
