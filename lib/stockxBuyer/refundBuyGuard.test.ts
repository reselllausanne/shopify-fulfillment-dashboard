import { describe, expect, it } from "vitest";
import { refundBlocksStockxBuy, refundSnapshotFromOrder } from "./refundBuyGuard";

describe("refundBlocksStockxBuy", () => {
  it("blocks a pending refund even when the line is still open (#7969)", () => {
    const snap = refundSnapshotFromOrder({
      cancelledAt: null,
      displayFinancialStatus: "PARTIALLY_REFUNDED",
      refunds: [
        {
          refundLineItems: { edges: [] },
          transactions: {
            edges: [{ node: { kind: "REFUND", status: "PENDING", amountSet: { shopMoney: { amount: "152.8" } } } }],
          },
        },
      ],
    });
    expect(refundBlocksStockxBuy(snap, { sku: "FV2295-002-39", saleChf: 215 })).toBe("refund_pending");
  });

  it("lets a completed shipping refund stay buyable", () => {
    const snap = refundSnapshotFromOrder({
      displayFinancialStatus: "PARTIALLY_REFUNDED",
      refunds: [
        {
          refundLineItems: { edges: [] },
          transactions: {
            edges: [{ node: { kind: "REFUND", status: "SUCCESS", amountSet: { shopMoney: { amount: "20" } } } }],
          },
        },
      ],
    });
    expect(refundBlocksStockxBuy(snap, { sku: "FV2295-002-39", saleChf: 215 })).toBeNull();
  });

  it("blocks a refund that names this sku", () => {
    const snap = refundSnapshotFromOrder({
      displayFinancialStatus: "PARTIALLY_REFUNDED",
      refunds: [
        {
          refundLineItems: { edges: [{ node: { lineItem: { sku: "FV2295-002-39" } } }] },
          transactions: { edges: [] },
        },
      ],
    });
    expect(refundBlocksStockxBuy(snap, { sku: "FV2295-002-39", saleChf: 215 })).toBe("refunded_line");
    expect(refundBlocksStockxBuy(snap, { sku: "FV2295-002-38.5", saleChf: 192 })).toBeNull();
  });

  it("blocks a cancelled order", () => {
    expect(
      refundBlocksStockxBuy(
        { cancelledAt: "2027-01-02T13:37:39Z", financialStatus: "PAID", transactions: [], refundedSkus: [], moneyOnlySuccessAmounts: [] },
        { sku: "X", saleChf: 100 }
      )
    ).toBe("cancelled");
  });
});
