import { describe, expect, it } from "vitest";
import { classify, noteFamily } from "./audit-manual-locks";

describe("audit-manual-locks", () => {
  it("note family = first token, lower-cased", () => {
    expect(noteFamily("restock:liquidation 2026-11-30 scan")).toBe("restock:liquidation");
    expect(noteFamily("  JMoney-Kicks:price-lock")).toBe("jmoney-kicks:price-lock");
    expect(noteFamily(null)).toBe("(empty)");
  });

  it("classifies by shelf presence and stock claim", () => {
    expect(classify({ manualStock: 3, physicalQty: 2, manualNote: "x" })).toBe("shelf");
    expect(classify({ manualStock: 3, physicalQty: 0, manualNote: "x" })).toBe("sold_out_locked");
    expect(classify({ manualStock: 0, physicalQty: 0, manualNote: "x" })).toBe("zero_locked");
    expect(classify({ manualStock: null, physicalQty: 0, manualNote: "x" })).toBe("no_stock_claim");
  });
});
