/**
 * Per-product ingest logs were 11 lines each, ~200 000 lines a day across worker-pckt-changes
 * and worker-ops-background (audit 2026-12-07) and hid every real message. This folds them
 * into one line per `maxProducts` products or `maxAgeMs`, whichever comes first.
 * Pure accumulator; the caller decides what to print.
 */
export type IngestCounts = {
  offered: number;
  created: number;
  updated: number;
  stockZeroed: number;
  mappingsInserted: number;
  mappingsUpdated: number;
  remappedToCanonical: number;
  feedScheduled: boolean;
  durationMs: number;
};

export type IngestBatchSummary = IngestCounts & {
  products: number;
  feedScheduledProducts: number;
  windowMs: number;
  maxDurationMs: number;
};

export class IngestLogBatch {
  private acc: IngestBatchSummary | null = null;
  private since = 0;

  constructor(
    private readonly opts: { maxProducts: number; maxAgeMs: number } = { maxProducts: 200, maxAgeMs: 60_000 }
  ) {}

  /** Add one product; returns a summary when the batch is due, else null. */
  add(c: IngestCounts, now = Date.now()): IngestBatchSummary | null {
    if (!this.acc) {
      this.since = now;
      this.acc = {
        products: 0,
        offered: 0,
        created: 0,
        updated: 0,
        stockZeroed: 0,
        mappingsInserted: 0,
        mappingsUpdated: 0,
        remappedToCanonical: 0,
        feedScheduled: false,
        feedScheduledProducts: 0,
        durationMs: 0,
        maxDurationMs: 0,
        windowMs: 0,
      };
    }
    const a = this.acc;
    a.products += 1;
    a.offered += c.offered;
    a.created += c.created;
    a.updated += c.updated;
    a.stockZeroed += c.stockZeroed;
    a.mappingsInserted += c.mappingsInserted;
    a.mappingsUpdated += c.mappingsUpdated;
    a.remappedToCanonical += c.remappedToCanonical;
    if (c.feedScheduled) {
      a.feedScheduled = true;
      a.feedScheduledProducts += 1;
    }
    a.durationMs += c.durationMs;
    a.maxDurationMs = Math.max(a.maxDurationMs, c.durationMs);
    return this.flushIfDue(now);
  }

  /** Summary when `maxProducts` reached or the window is older than `maxAgeMs`. */
  flushIfDue(now = Date.now()): IngestBatchSummary | null {
    if (!this.acc) return null;
    if (this.acc.products < this.opts.maxProducts && now - this.since < this.opts.maxAgeMs) return null;
    return this.flush(now);
  }

  flush(now = Date.now()): IngestBatchSummary | null {
    if (!this.acc) return null;
    const out = { ...this.acc, windowMs: now - this.since };
    this.acc = null;
    return out;
  }
}
