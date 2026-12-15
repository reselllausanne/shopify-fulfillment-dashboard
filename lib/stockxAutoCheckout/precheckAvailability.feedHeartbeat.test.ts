import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();

vi.mock("@/app/lib/prisma", () => ({
  prisma: { supplierVariant: { findMany: (...args: unknown[]) => findMany(...args) } },
}));

import { getStockxFeedHeartbeat } from "@/lib/stockxAutoCheckout/precheckAvailability";

// The heartbeat is cached for 2 min keyed on the `now` argument: each test uses a `now`
// well past the previous one so it never reads the previous test's cached value.
let tick = Date.parse("2026-12-10T00:00:00.000Z");
function nextNow(): Date {
  tick += 10 * 60_000;
  return new Date(tick);
}

describe("getStockxFeedHeartbeat", () => {
  beforeEach(() => {
    findMany.mockReset();
  });

  it("newest-updated row has an old lastSyncAt but another of the 200 is fresh → returns the fresh one", async () => {
    const fresh = new Date("2026-12-10T08:00:00.000Z");
    findMany.mockResolvedValue([
      { lastSyncAt: new Date("2026-11-01T00:00:00.000Z") }, // price-lock edit bumped updatedAt only
      { lastSyncAt: null },
      { lastSyncAt: fresh },
      { lastSyncAt: new Date("2026-12-09T20:00:00.000Z") },
    ]);
    const r = await getStockxFeedHeartbeat(nextNow());
    expect(r?.toISOString()).toBe(fresh.toISOString());
    expect(findMany).toHaveBeenCalledWith({
      where: { supplierVariantId: { startsWith: "stx_" }, stock: { gt: 0 } },
      orderBy: { updatedAt: "desc" },
      take: 200,
      select: { lastSyncAt: true },
    });
  });

  it("all lastSyncAt null → null", async () => {
    findMany.mockResolvedValue([{ lastSyncAt: null }, { lastSyncAt: null }]);
    expect(await getStockxFeedHeartbeat(nextNow())).toBeNull();
  });

  it("no rows → null", async () => {
    findMany.mockResolvedValue([]);
    expect(await getStockxFeedHeartbeat(nextNow())).toBeNull();
  });

  it("serves the cached value within the TTL (single query)", async () => {
    const t = nextNow();
    findMany.mockResolvedValue([{ lastSyncAt: new Date("2026-12-10T09:00:00.000Z") }]);
    const a = await getStockxFeedHeartbeat(t);
    const b = await getStockxFeedHeartbeat(new Date(t.getTime() + 30_000));
    expect(b).toBe(a);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
