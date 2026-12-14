import type { LiveLane, LiveQuoteHint } from "@/lib/stockxAutoCheckout/liveQuote";
import type { LedgerEvent } from "@/lib/stockxBuyer/ledger";

/**
 * The live-quote guard refuses a page total far from the pckt quote (misparse or market jump).
 * A misparse moves from one read to the next; a page that shows the same total read after read,
 * over half an hour, is the real price and the quote is the stale side (#8048: page 230.70 vs
 * quote 201.67 for four days, 20 refusals). Then the page total becomes the reference.
 */
export const STABLE_PAGE_MIN_READS = 3;
export const STABLE_PAGE_MIN_SPAN_MS = 30 * 60_000;
export const STABLE_PAGE_TOLERANCE_CHF = 1;
export const STABLE_PAGE_MAX_AGE_MS = 3 * 24 * 60 * 60_000;

export type PageRead = { t: number; lane: LiveLane; pageChf: number };

const MISMATCH_RE = /live quote mismatch — page ([\d.]+) vs live (STANDARD|EXPRESS|EXPEDITED) /;

/** Pure: the page totals the checkout read for `key` when it refused on the live-quote guard, oldest first. */
export function priceMovedReads(events: readonly LedgerEvent[], key: string): PageRead[] {
  const out: PageRead[] = [];
  for (const e of events) {
    if (e.ev !== "state" || e.state.key !== key) continue;
    const m = MISMATCH_RE.exec(String(e.state.detail ?? ""));
    if (!m) continue;
    const pageChf = Number(m[1]);
    if (Number.isFinite(pageChf) && pageChf > 0) out.push({ t: e.t, lane: m[2] as LiveLane, pageChf });
  }
  return out;
}

/** Pure: the total the last reads agree on (same lane, ±1 CHF, ≥3 reads spanning ≥30 min, last 3 days), else null. */
export function stablePageTotal(reads: readonly PageRead[], now: number = Date.now()): PageRead | null {
  const recent = reads.filter((r) => now - r.t <= STABLE_PAGE_MAX_AGE_MS);
  const last = recent[recent.length - 1];
  if (!last) return null;
  const run: PageRead[] = [];
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const r = recent[i]!;
    if (r.lane !== last.lane || Math.abs(r.pageChf - last.pageChf) > STABLE_PAGE_TOLERANCE_CHF) break;
    run.push(r);
  }
  if (run.length < STABLE_PAGE_MIN_READS) return null;
  if (last.t - run[run.length - 1]!.t < STABLE_PAGE_MIN_SPAN_MS) return null;
  return last;
}

/** Pure: the quote with the stable page total as that lane's reference (the page must still show it). */
export function trustStablePage(hint: LiveQuoteHint, stable: PageRead): LiveQuoteHint {
  return { ...hint, lanes: { ...hint.lanes, [stable.lane]: stable.pageChf } };
}
