import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const updateMany = vi.fn();
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusFeedRun: {
      findMany: (...a: unknown[]) => findMany(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
    },
  },
  prismaDirect: null,
}));

import { reconcileStaleFeedRuns } from "@/galaxus/ops/feedPipelineCore";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe("reconcileStaleFeedRuns", () => {
  beforeEach(() => {
    findMany.mockReset();
    updateMany.mockReset();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("no open run: one read, no UPDATE", async () => {
    findMany.mockResolvedValue([]);
    await reconcileStaleFeedRuns();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ finishedAt: null });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("open runs inside their window: no UPDATE", async () => {
    findMany.mockResolvedValue([
      { scope: "master-specs", startedAt: minutesAgo(170) },
      { scope: "stock-price", startedAt: minutesAgo(290) },
      { scope: "other", startedAt: minutesAgo(80) },
    ]);
    await reconcileStaleFeedRuns();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("only the sweep whose scope has a run past its cutoff is issued, with the same conditions", async () => {
    findMany.mockResolvedValue([
      { scope: "master-specs", startedAt: minutesAgo(10) },
      { scope: "stock", startedAt: minutesAgo(301) },
    ]);
    await reconcileStaleFeedRuns();
    expect(updateMany).toHaveBeenCalledTimes(1);
    const arg = updateMany.mock.calls[0][0];
    expect(arg.where.finishedAt).toBeNull();
    expect(arg.where.scope).toEqual({ in: ["stock", "price", "stock-price", "full"] });
    expect(arg.where.startedAt.lt).toBeInstanceOf(Date);
    expect(arg.data.success).toBe(false);
    expect(arg.data.errorMessage).toBe("Stale stock/price feed run timed out");
  });

  it("master-specs (3 h) and other scopes (custom max age) each get their sweep", async () => {
    findMany.mockResolvedValue([
      { scope: "master-specs", startedAt: minutesAgo(181) },
      { scope: "images", startedAt: minutesAgo(31) },
    ]);
    await reconcileStaleFeedRuns(30 * 60_000);
    expect(updateMany.mock.calls.map(([a]) => a.data.errorMessage)).toEqual([
      "Stale master-specs feed run timed out",
      "Stale feed run timed out",
    ]);
    expect(updateMany.mock.calls[1][0].where.scope).toEqual({
      notIn: ["master-specs", "stock", "price", "stock-price", "full"],
    });
  });
});
