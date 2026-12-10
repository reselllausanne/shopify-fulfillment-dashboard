import { beforeEach, describe, expect, it, vi } from "vitest";

const { orderMatchFindMany } = vi.hoisted(() => ({ orderMatchFindMany: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({ prisma: { orderMatch: { findMany: orderMatchFindMany } } }));
vi.mock("@/lib/shopifyAdmin", () => ({ shopifyGraphQL: vi.fn() }));
vi.mock("@/lib/stockxDelayRebuy/attemptCancelRebuy", () => ({ attemptCancelRebuy: vi.fn() }));
vi.mock("@/lib/stockxDelayRebuy/sendCustomer", () => ({ sendCustomerDelayMail: vi.fn() }));
vi.mock("@/lib/stockxDelayRebuy/flags", () => ({
  isAutoRebuyOnCancelEnabled: () => false,
  isCustomerDelayMailEnabled: () => false,
}));

import { runStaleCancelSweep } from "@/lib/stockxDelayRebuy/sweepStaleCancelled";

describe("stale cancel sweep reads every terminal spelling, not only CANCELLED / REFUNDED", () => {
  beforeEach(() => {
    orderMatchFindMany.mockReset();
    orderMatchFindMany.mockResolvedValue([]);
    process.env.STOCKX_CANCEL_SWEEP = "1";
  });

  it("selects on contains CANCEL / REFUND (case-insensitive)", async () => {
    await runStaleCancelSweep();
    const where = orderMatchFindMany.mock.calls[0][0].where;
    expect(where.supplierSource).toBe("STOCKX");
    expect(where.OR).toEqual([
      { stockxStatus: { contains: "CANCEL", mode: "insensitive" } },
      { stockxStatus: { contains: "REFUND", mode: "insensitive" } },
    ]);
    expect(where.stockxStatus).toBeUndefined();
  });
});
