import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { needsHiddenSizeRewrite } from "@/pckt/ingest";
import { liveVariantsFromPayload } from "@/shopify/stx/stxStockShopify";

const hidden = { id: "h", hidden: true, size: "11", total_asks: 4, prices: [{ type: "standard", price: 31, asks: 2 }], identifiers: [] };
const visible = { id: "v", hidden: false, size: "11W", total_asks: 5, prices: [{ type: "standard", price: 112, asks: 5 }], identifiers: [] };

describe("needsHiddenSizeRewrite", () => {
  it("rewrites once a product that still has asks on a hidden size", () => {
    const merged = { variants: [visible, hidden], hidden_sizes_dropped: true };
    expect(needsHiddenSizeRewrite({ variants: [visible, hidden] }, merged)).toBe(true);
    expect(needsHiddenSizeRewrite(merged, merged)).toBe(false);
  });

  it("leaves other products alone", () => {
    expect(needsHiddenSizeRewrite({}, { variants: [visible] })).toBe(false);
    expect(needsHiddenSizeRewrite({}, { variants: [visible, { ...hidden, total_asks: 0 }] })).toBe(false);
  });
});

describe("web stock", () => {
  it("counts no ask on a hidden size", () => {
    const live = liveVariantsFromPayload({ variants: [visible, hidden] });
    expect(live.map((l) => l.asks)).toEqual([5, 0]);
    expect(live[1]!.minAsk).toBeNull();
  });
});
