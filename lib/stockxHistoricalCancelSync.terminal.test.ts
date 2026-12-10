import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  shopFindMany: vi.fn(),
  shopUpdate: vi.fn(),
  gxFindMany: vi.fn(),
  gxUpdate: vi.fn(),
  dcFindMany: vi.fn(),
  dcUpdate: vi.fn(),
  unitUpdateMany: vi.fn(),
  history: vi.fn(),
  tokens: vi.fn(),
}));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    orderMatch: { findMany: m.shopFindMany, update: m.shopUpdate },
    galaxusStockxMatch: { findMany: m.gxFindMany, update: m.gxUpdate },
    decathlonStockxMatch: { findMany: m.dcFindMany, update: m.dcUpdate },
    stxPurchaseUnit: { updateMany: m.unitUpdateMany },
  },
}));
vi.mock("@/galaxus/stx/buyingOrdersCache", () => ({ getCachedStockxBuyingOrders: m.history }));
vi.mock("@/lib/stockxToken", () => ({ listStockxAccountTokens: m.tokens }));

import { syncLinkedMatchesFromStockxHistory } from "@/lib/stockxHistoricalCancelSync";

const node = (orderNumber: string, statusKey: string) => ({ orderNumber, state: { statusKey } });

describe("history sync: NULL-status matches are refreshed and terminal buys close their unit", () => {
  beforeEach(() => {
    Object.values(m).forEach((f) => f.mockReset());
    m.tokens.mockResolvedValue([{ token: "t" }]);
    m.history.mockResolvedValue({
      nodes: [node("03-AAA", "CANCELED"), node("03-BBB", "REFUNDED"), node("03-CCC", "AC_RECEIVED")],
    });
    m.shopFindMany.mockResolvedValue([]);
    m.dcFindMany.mockResolvedValue([]);
    m.gxFindMany.mockResolvedValue([
      { id: "m1", stockxOrderNumber: "03-AAA", stockxOrderId: "uuid-a", stockxStatus: null },
      { id: "m2", stockxOrderNumber: "03-BBB", stockxOrderId: "uuid-b", stockxStatus: "AC_RECEIVED" },
    ]);
    m.unitUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("selectors include NULL on nullable tables, not on OrderMatch", async () => {
    await syncLinkedMatchesFromStockxHistory();
    const gxWhere = JSON.stringify(m.gxFindMany.mock.calls[0][0].where);
    const dcWhere = JSON.stringify(m.dcFindMany.mock.calls[0][0].where);
    const shopWhere = JSON.stringify(m.shopFindMany.mock.calls[0][0].where);
    expect(gxWhere).toContain('"stockxStatus":null');
    expect(dcWhere).toContain('"stockxStatus":null');
    expect(shopWhere).not.toContain('"stockxStatus":null');
  });

  it("writes the terminal status on the NULL row and closes the units, one call per status", async () => {
    const res = await syncLinkedMatchesFromStockxHistory();
    expect(m.gxUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "m1" }, data: expect.objectContaining({ stockxStatus: "CANCELLED" }) }));
    expect(m.gxUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "m2" }, data: expect.objectContaining({ stockxStatus: "REFUNDED" }) }));
    expect(res.galaxusUpdated).toBe(2);

    expect(m.unitUpdateMany).toHaveBeenCalledTimes(2);
    const byReason = Object.fromEntries(
      m.unitUpdateMany.mock.calls.map(([a]) => [a.data.cancelledReason, a.where])
    );
    expect(byReason.stockx_cancelled.cancelledAt).toBeNull();
    expect(byReason.stockx_cancelled.OR).toEqual(
      expect.arrayContaining([{ stockxOrderId: { in: ["uuid-a"] } }, { stockxOrderNumber: { in: expect.arrayContaining(["03-AAA"]) } }])
    );
    expect(byReason.stockx_refunded.OR).toEqual(expect.arrayContaining([{ stockxOrderId: { in: ["uuid-b"] } }]));
    expect(res.unitsClosed).toBe(2);
  });

  it("a live buy (AC_RECEIVED) never closes anything", async () => {
    m.history.mockResolvedValue({ nodes: [node("03-CCC", "AC_RECEIVED")] });
    const res = await syncLinkedMatchesFromStockxHistory();
    expect(m.unitUpdateMany).not.toHaveBeenCalled();
    expect(res.unitsClosed).toBe(0);
  });
});
