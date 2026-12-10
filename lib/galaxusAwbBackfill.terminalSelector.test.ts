import { beforeEach, describe, expect, it, vi } from "vitest";

const { gxFindMany } = vi.hoisted(() => ({ gxFindMany: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { galaxusStockxMatch: { findMany: gxFindMany } } }));

import { selectGalaxusAwbCandidates } from "./galaxusAwbBackfill";

describe("Galaxus AWB candidates: links with a NULL StockX status are selected again", () => {
  beforeEach(() => {
    gxFindMany.mockReset();
    gxFindMany.mockResolvedValue([]);
  });

  it("both pools (recent + longest-stale) keep NULL rows and drop every cancelled / refunded spelling", async () => {
    await selectGalaxusAwbCandidates({ since: new Date("2026-10-01"), limit: 10, includeFulfilled: false });
    expect(gxFindMany).toHaveBeenCalledTimes(2);
    for (const [arg] of gxFindMany.mock.calls) {
      const and = arg.where.AND as any[];
      expect(and).toHaveLength(1);
      // OR: [ status IS NULL, NOT (contains CANCEL | contains REFUND) ]
      expect(and[0].OR[0]).toEqual({ stockxStatus: null });
      expect(JSON.stringify(and[0].OR[1])).toMatch(/CANCEL[\s\S]*REFUND/);
      // The old exact list is gone.
      expect(arg.where.NOT).toBeUndefined();
    }
  });
});
