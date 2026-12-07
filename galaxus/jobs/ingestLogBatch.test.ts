import { describe, expect, it } from "vitest";
import { IngestLogBatch, type IngestCounts } from "./ingestLogBatch";

const one = (over: Partial<IngestCounts> = {}): IngestCounts => ({
  offered: 10,
  created: 0,
  updated: 10,
  stockZeroed: 0,
  mappingsInserted: 0,
  mappingsUpdated: 0,
  remappedToCanonical: 0,
  feedScheduled: true,
  durationMs: 3000,
  ...over,
});

describe("IngestLogBatch", () => {
  it("sums products and flushes at maxProducts", () => {
    const b = new IngestLogBatch({ maxProducts: 3, maxAgeMs: 60_000 });
    expect(b.add(one(), 1000)).toBeNull();
    expect(b.add(one({ created: 2, feedScheduled: false, durationMs: 500 }), 2000)).toBeNull();
    const s = b.add(one({ stockZeroed: 1 }), 3000);
    expect(s).toMatchObject({ products: 3, offered: 30, created: 2, updated: 30, stockZeroed: 1, feedScheduled: true, feedScheduledProducts: 2, durationMs: 6500, maxDurationMs: 3000, windowMs: 2000 });
    expect(b.flush()).toBeNull();
  });

  it("flushes on age even with few products", () => {
    const b = new IngestLogBatch({ maxProducts: 200, maxAgeMs: 60_000 });
    expect(b.add(one(), 0)).toBeNull();
    expect(b.flushIfDue(59_999)).toBeNull();
    expect(b.flushIfDue(60_000)?.products).toBe(1);
    expect(b.flushIfDue(70_000)).toBeNull();
  });
});
