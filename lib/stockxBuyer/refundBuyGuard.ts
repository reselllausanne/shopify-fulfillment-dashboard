/**
 * A Shopify refund in flight must stop the StockX buy.
 * 2026-01-02 #7969: refund of CHF 152.80 was pending, the fulfillment hold was released,
 * and the buyer bought the Vomero Roam anyway. A completed shipping refund stays buyable.
 */

export type RefundTx = {
  kind?: string | null;
  status?: string | null;
  amount?: number | null;
};

export type RefundSnapshot = {
  cancelledAt?: string | null;
  financialStatus?: string | null;
  transactions: RefundTx[];
  /** SKUs named on refund line items. Empty when the refund returned money only. */
  refundedSkus: string[];
  /** Amounts of successful refunds that named no line item. */
  moneyOnlySuccessAmounts: number[];
};

const PENDING = new Set(["PENDING", "AWAITING_RESPONSE", "UNKNOWN"]);

export function refundBlocksStockxBuy(
  snap: RefundSnapshot,
  line: { sku?: string | null; saleChf?: number | null }
): string | null {
  if (snap.cancelledAt) return "cancelled";
  const fin = String(snap.financialStatus ?? "").toUpperCase();
  if (fin.includes("VOID") || (fin.includes("REFUND") && !fin.includes("PARTIAL"))) return "refunded";

  for (const tx of snap.transactions) {
    if (String(tx.kind ?? "").toUpperCase() !== "REFUND") continue;
    if (PENDING.has(String(tx.status ?? "").toUpperCase())) return "refund_pending";
  }

  const sku = String(line.sku ?? "").trim().toUpperCase();
  if (sku && snap.refundedSkus.some((s) => s.trim().toUpperCase() === sku)) return "refunded_line";

  const sale = Number(line.saleChf);
  if (Number.isFinite(sale) && sale > 0) {
    for (const amount of snap.moneyOnlySuccessAmounts) {
      if (amount >= sale * 0.4) return "refunded_line";
    }
  }
  return null;
}

export function refundSnapshotFromOrder(node: {
  cancelledAt?: string | null;
  displayFinancialStatus?: string | null;
  refunds?: Array<{
    refundLineItems?: { edges?: Array<{ node?: { lineItem?: { sku?: string | null } | null } | null }> };
    transactions?: { edges?: Array<{ node?: { kind?: string | null; status?: string | null; amountSet?: { shopMoney?: { amount?: string | null } | null } | null } | null }> };
  }> | null;
}): RefundSnapshot {
  const transactions: RefundTx[] = [];
  const refundedSkus: string[] = [];
  const moneyOnlySuccessAmounts: number[] = [];
  for (const refund of node.refunds ?? []) {
    const skus = (refund.refundLineItems?.edges ?? [])
      .map((e) => String(e?.node?.lineItem?.sku ?? "").trim())
      .filter(Boolean);
    refundedSkus.push(...skus);
    let successAmount = 0;
    let anySuccess = false;
    for (const edge of refund.transactions?.edges ?? []) {
      const tx = edge?.node;
      if (!tx) continue;
      const amount = Number(tx.amountSet?.shopMoney?.amount ?? 0);
      transactions.push({ kind: tx.kind, status: tx.status, amount });
      if (String(tx.kind ?? "").toUpperCase() === "REFUND" && String(tx.status ?? "").toUpperCase() === "SUCCESS") {
        anySuccess = true;
        successAmount += Number.isFinite(amount) ? amount : 0;
      }
    }
    if (anySuccess && skus.length === 0 && successAmount > 0) moneyOnlySuccessAmounts.push(successAmount);
  }
  return {
    cancelledAt: node.cancelledAt ?? null,
    financialStatus: node.displayFinancialStatus ?? null,
    transactions,
    refundedSkus,
    moneyOnlySuccessAmounts,
  };
}
