import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  gxFindMany: vi.fn(),
  gxUpdateMany: vi.fn(),
  shopFindMany: vi.fn(),
  shopUpdateMany: vi.fn(),
  unitUpdateMany: vi.fn(),
}));
vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    galaxusStockxMatch: { findMany: m.gxFindMany, updateMany: m.gxUpdateMany },
    orderMatch: { findMany: m.shopFindMany, updateMany: m.shopUpdateMany },
    stxPurchaseUnit: { updateMany: m.unitUpdateMany },
  },
}));
vi.mock("imapflow", () => ({ ImapFlow: class {} }));
vi.mock("mailparser", () => ({ simpleParser: vi.fn() }));
vi.mock("@/lib/stockxEmailOtp", () => ({ collectRecipientHints: vi.fn() }));
vi.mock("@/lib/stockxPromo/codes", () => ({ accountForRecipients: vi.fn() }));
vi.mock("@/lib/stockxHistoricalCancelSync", () => ({ syncLinkedMatchesFromStockxHistory: vi.fn() }));
vi.mock("@/lib/stockxBuyer/unrebuyableAlert", () => ({ noteUnrebuyable: vi.fn(), unrebuyableKey: vi.fn(() => "k") }));
vi.mock("@/lib/stockxBuyer/rebuyBlock", () => ({ rebuyBlockReason: vi.fn(async () => null) }));

import { applyRefundMails, type ScannedRefund } from "@/lib/stockxBuyer/refundWatch";

const mail = (over: Partial<ScannedRefund> = {}): ScannedRefund => ({
  kind: "cancel",
  product: "Nike Dunk Low",
  size: "42",
  stockxOrderNumber: "03-ABCDEF123",
  subject: "Order canceled",
  account: "galaxus",
  emailDate: "2026-12-10T08:00:00.000Z",
  ...over,
});

const gxRow = (over: Record<string, unknown> = {}) => ({
  stockxOrderNumber: "03-ABCDEF123",
  stockxStatus: "AC_RECEIVED",
  stockxOrderId: "uuid-1",
  matchType: "AUTO",
  galaxusProductName: "Nike Dunk Low",
  galaxusSize: "42",
  galaxusOrderRef: "G-1",
  ...over,
});

describe("refundWatch: a cancel / refund mail makes the match terminal and closes its unit", () => {
  beforeEach(() => {
    Object.values(m).forEach((f) => f.mockReset());
    m.shopFindMany.mockResolvedValue([]);
    m.unitUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("Galaxus: status update includes NULL-status rows, then the unit is closed by order number and id", async () => {
    m.gxFindMany.mockResolvedValue([gxRow()]);
    await applyRefundMails([mail()]);

    const upd = m.gxUpdateMany.mock.calls[0][0];
    expect(upd.data.stockxStatus).toBe("CANCELLED");
    // NULL branch present: DB_RECONCILE links (status NULL) are no longer skipped.
    expect(JSON.stringify(upd.where.AND)).toContain('"stockxStatus":null');

    expect(m.unitUpdateMany).toHaveBeenCalledTimes(1);
    const unit = m.unitUpdateMany.mock.calls[0][0];
    expect(unit.where.cancelledAt).toBeNull();
    expect(unit.where.OR).toEqual(
      expect.arrayContaining([
        { stockxOrderId: { in: ["uuid-1"] } },
        { stockxOrderNumber: { in: expect.arrayContaining(["03-ABCDEF123"]) } },
      ])
    );
    expect(unit.data.cancelledAt).toBeInstanceOf(Date);
    expect(unit.data.cancelledReason).toBe("stockx_cancelled");
  });

  it("Galaxus: a link already terminal on the match still gets its leftover unit closed (heal)", async () => {
    m.gxFindMany.mockResolvedValue([gxRow({ stockxStatus: "canceled_by_seller" })]);
    await applyRefundMails([mail({ kind: "refund" })]);
    expect(m.gxUpdateMany).not.toHaveBeenCalled();
    expect(m.unitUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.unitUpdateMany.mock.calls[0][0].data.cancelledReason).toBe("stockx_refunded");
  });

  it("Shopify: OrderMatch status is NOT NULL so no null filter is sent, and no unit is touched", async () => {
    m.gxFindMany.mockResolvedValue([]);
    m.shopFindMany.mockResolvedValue([
      {
        stockxOrderNumber: "03-ABCDEF123",
        stockxStatus: "SHIPPED",
        matchType: "AUTO",
        shopifyProductTitle: "Nike Dunk Low",
        shopifySizeEU: "42",
        shopifyOrderName: "#7001",
      },
    ]);
    await applyRefundMails([mail({ account: "shopify" })]);
    const upd = m.shopUpdateMany.mock.calls[0][0];
    expect(upd.data.stockxStatus).toBe("CANCELLED");
    expect(JSON.stringify(upd.where)).not.toContain('"stockxStatus":null');
    expect(m.unitUpdateMany).not.toHaveBeenCalled();
  });
});
