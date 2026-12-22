import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  gxMatchMany: vi.fn(),
  gxMatchFirst: vi.fn(),
  gxMatchUpsert: vi.fn(),
  dcMatchMany: vi.fn(),
  stxUnitMany: vi.fn(),
  omMany: vi.fn(),
  omFirst: vi.fn(),
  resolveOrder: vi.fn(),
  reserve: vi.fn(),
  status: vi.fn(),
  resolveVariant: vi.fn(),
  linkUnit: vi.fn(),
  shouldWrite: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusStockxMatch: {
      findMany: mocks.gxMatchMany,
      findFirst: mocks.gxMatchFirst,
      upsert: mocks.gxMatchUpsert,
    },
    decathlonStockxMatch: { findMany: mocks.dcMatchMany },
    stxPurchaseUnit: { findMany: mocks.stxUnitMany },
    orderMatch: { findMany: mocks.omMany, findFirst: mocks.omFirst },
  },
}));
vi.mock("@/galaxus/stx/purchaseUnits", () => ({
  resolveGalaxusOrderByIdOrRef: mocks.resolveOrder,
  reserveStxPurchaseUnitsForOrder: mocks.reserve,
  getStxLinkStatusForOrder: mocks.status,
  resolveSupplierVariantIdForGalaxusLine: mocks.resolveVariant,
  linkOldestPendingStxUnit: mocks.linkUnit,
  shouldWriteGalaxusMatchForLinkResult: mocks.shouldWrite,
}));
vi.mock("@/lib/stockxToken", () => ({
  resolveStockxBearerToken: vi.fn().mockResolvedValue({ token: "t", source: "test" }),
  listStockxAccountTokens: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/galaxus/stx/buyingOrdersCache", () => ({
  getCachedStockxBuyingOrders: vi.fn().mockResolvedValue({ nodes: [], fromCache: true, durationMs: 0 }),
}));

const fetchDetails = vi.hoisted(() => vi.fn());
vi.mock("@/galaxus/stx/stockxClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/galaxus/stx/stockxClient")>()),
  fetchStockxBuyOrderDetailsFull: fetchDetails,
}));

import { autoLinkUnclaimedStockxBuysForGalaxusOrder } from "@/galaxus/orders/autoLinkStockxBuys";

const buyNode = {
  chainId: "chain-8047",
  orderId: "ord-8047",
  orderNumber: "03-SHOP8047",
  purchaseDate: "2026-12-09T09:00:00.000Z",
  creationDate: "2026-12-09T09:00:00.000Z",
  amount: 100,
  currencyCode: "CHF",
  state: { statusKey: "PENDING", statusTitle: "Pending" },
  productVariant: { id: "var-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchDetails.mockResolvedValue({ order: { payment: { settledAmount: { value: "128.13", currency: "CHF" } } } });
  mocks.resolveOrder.mockResolvedValue({
    id: "gx-db-1",
    galaxusOrderId: "215509412",
    orderDate: "2026-12-09T08:00:00.000Z",
    currencyCode: "CHF",
    cancelledAt: null,
    archivedAt: null,
    lines: [
      {
        id: "line-1",
        providerKey: "STX_NIKE",
        gtin: "123",
        quantity: 1,
        lineNumber: 1,
        productName: "Nike Dunk",
        unitNetPrice: 1,
        lineNetAmount: 1,
        vatRate: 8.1,
      },
    ],
  });
  mocks.gxMatchMany.mockResolvedValue([]);
  mocks.gxMatchFirst.mockResolvedValue(null);
  mocks.gxMatchUpsert.mockResolvedValue({ id: "gx-match-1" });
  mocks.dcMatchMany.mockResolvedValue([]);
  mocks.stxUnitMany.mockResolvedValue([]);
  mocks.omMany.mockResolvedValue([]);
  mocks.omFirst.mockResolvedValue(null);
  mocks.reserve.mockResolvedValue(undefined);
  mocks.status.mockResolvedValue({ buckets: [{ linked: 0, needed: 1 }] });
  mocks.resolveVariant.mockResolvedValue("stx_var-1");
  mocks.linkUnit.mockResolvedValue({ status: "linked" });
  mocks.shouldWrite.mockReturnValue(true);
});

const run = () =>
  autoLinkUnclaimedStockxBuysForGalaxusOrder("215509412", {
    skipReserve: true,
    prefetchedBuys: [{ node: buyNode as any, token: "t" }],
  });

describe("Galaxus auto-link vs Shopify claims", () => {
  it("control: an unclaimed buy is linked", async () => {
    const res = await run();
    expect(res.linked).toBe(1);
    expect(mocks.gxMatchUpsert).toHaveBeenCalledTimes(1);
  });

  it("buy already linked to a Shopify OrderMatch (in the claim index) is NOT linked to Galaxus", async () => {
    mocks.omMany.mockResolvedValue([
      { id: "om-8047", stockxOrderNumber: "03-SHOP8047", stockxOrderId: "ord-8047" },
    ]);
    const res = await run();
    expect(res.linked).toBe(0);
    expect(mocks.linkUnit).not.toHaveBeenCalled();
    expect(mocks.gxMatchUpsert).not.toHaveBeenCalled();
  });

  it("buy linked to Shopify after the index was built is still refused (direct re-check, before the unit link)", async () => {
    mocks.omFirst.mockResolvedValue({
      id: "om-8047",
      shopifyOrderName: "#8047",
      shopifyLineItemId: "li-8047",
    });
    const res = await run();
    expect(res.linked).toBe(0);
    expect(mocks.linkUnit).not.toHaveBeenCalled();
    expect(mocks.gxMatchUpsert).not.toHaveBeenCalled();
  });

  it("records the amount really paid (fees included), not the list ask", async () => {
    await run();
    expect(fetchDetails).toHaveBeenCalledWith("t", { chainId: "chain-8047", orderId: "ord-8047" });
    expect(mocks.gxMatchUpsert.mock.calls[0][0].create.stockxAmount).toBe(128.13);
  });

  it("falls back on the all-in estimate when StockX refuses the order page", async () => {
    fetchDetails.mockRejectedValue(new Error("429"));
    const res = await run();
    expect(res.linked).toBe(1);
    expect(mocks.gxMatchUpsert.mock.calls[0][0].create.stockxAmount).toBe(127.5);
  });
});
