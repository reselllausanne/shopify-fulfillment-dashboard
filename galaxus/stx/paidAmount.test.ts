import { describe, expect, it, vi } from "vitest";
import { paidAmountFromList, resolvePaidAmount } from "@/galaxus/stx/paidAmount";

const node = { chainId: "c", orderId: "o", amount: 100, currencyCode: "CHF" };
const settled = (value: unknown) => ({ order: { payment: { settledAmount: { value, currency: "CHF" } } } });

describe("paidAmountFromList", () => {
  it("adds the fees to a bare ask", () => {
    expect(paidAmountFromList(100, "CHF")).toEqual({ amount: 127.5, currency: "CHF", source: "estimated" });
  });
  it("keeps an all-in total, and a foreign amount, as they are", () => {
    expect(paidAmountFromList(134.62, "CHF")?.amount).toBe(134.62);
    expect(paidAmountFromList(100, "EUR")).toEqual({ amount: 100, currency: "EUR", source: "list" });
  });
  it("returns null without a usable amount", () => {
    for (const v of [null, undefined, "", 0, "abc"]) expect(paidAmountFromList(v, "CHF")).toBeNull();
  });
});

describe("resolvePaidAmount", () => {
  it("uses the settled amount of the order", async () => {
    const fetch = vi.fn().mockResolvedValue(settled("129.9"));
    expect(await resolvePaidAmount(node, fetch)).toEqual({ amount: 129.9, currency: "CHF", source: "settled" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not call StockX when the list already gives an all-in total", async () => {
    const fetch = vi.fn();
    expect((await resolvePaidAmount({ ...node, amount: 128.4 }, fetch))?.amount).toBe(128.4);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("estimates when the order is refused, empty, too slow or unreachable", async () => {
    const cases = [
      vi.fn().mockRejectedValue(new Error("403")),
      vi.fn().mockResolvedValue({ order: null }),
      vi.fn().mockResolvedValue(settled("0")),
      vi.fn(() => new Promise<null>(() => {})),
      null,
    ];
    for (const fetch of cases) {
      expect((await resolvePaidAmount(node, fetch, 5))?.source).toBe("estimated");
    }
  });
});
