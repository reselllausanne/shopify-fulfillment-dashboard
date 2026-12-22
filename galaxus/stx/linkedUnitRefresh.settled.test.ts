import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ units: vi.fn(), unitUpdate: vi.fn(), matches: vi.fn(), matchUpdate: vi.fn(), details: vi.fn() }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    stxPurchaseUnit: { findMany: m.units, update: m.unitUpdate },
    galaxusStockxMatch: { findMany: m.matches, updateMany: m.matchUpdate },
  },
}));
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/galaxus/stx/stockxClient")>()),
  fetchStockxBuyOrderDetailsFull: m.details,
}));

import { refreshLinkedStxUnitsByStoredRefs } from "@/galaxus/stx/linkedUnitRefresh";

const run = async (settled: number | null, payment: unknown) => {
  m.units.mockResolvedValue([{ id: "u1", stockxOrderId: "o1", stockxOrderNumber: "03-A", stockxSettledAmount: settled }]);
  m.matches.mockResolvedValue([{ stockxOrderId: "o1", stockxChainId: "c1", stockxAmount: settled }]);
  m.details.mockResolvedValue({ order: { orderNumber: "03-A", checkoutType: "X", payment }, awb: null, etaMin: null, etaMax: null });
  const stats = await refreshLinkedStxUnitsByStoredRefs("t", "G1");
  expect(stats.refreshed).toBe(1);
  return m.matchUpdate.mock.calls[0][0].data.stockxAmount;
};

describe("refresh of the amount paid", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.matchUpdate.mockResolvedValue({ count: 1 });
  });
  it("replaces an estimate with the settled amount, higher or lower", async () => {
    expect(await run(127.5, { settledAmount: { value: "131.2", currency: "CHF" } })).toBe(131.2);
  });
  it("never replaces a recorded amount with an estimate", async () => {
    const estimate = { settledAmount: { value: "127.5", currency: "CHF" }, estimatedFromAsk: true };
    expect(await run(131.2, estimate)).toBeUndefined();
    expect(m.unitUpdate.mock.calls[0][0].data.stockxSettledAmount).toBeUndefined();
  });
  it("uses the estimate when nothing is recorded", async () => {
    expect(await run(null, { settledAmount: { value: "127.5", currency: "CHF" }, estimatedFromAsk: true })).toBe(127.5);
  });
});
