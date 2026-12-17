import { describe, expect, it } from "vitest";
import { crossEuByGtin, legacyChartLookup, planOptionRenames, planSize } from "../plan";

describe("which Shopify sizes were bare US numbers", () => {
  it("Dr. Martens US M 6 was titled 6 and becomes 38 by the chart", () => {
    expect(planSize({ brand: "Dr. Martens", gender: "men", sizeUs: "US M 6", sizeEu: "6" })).toEqual({ currentTitle: "6", bare: true, proposed: "38", source: "chart" });
  });
  it("a real StockX EU size or an old chart size was never bare", () => {
    expect(planSize({ brand: "Nike", gender: "men", sizeUs: "US M 10", sizeEu: "44" }).bare).toBe(false);
    expect(planSize({ brand: "Nike", gender: "men", sizeUs: "US M 10", sizeEu: null })).toMatchObject({ currentTitle: "44", bare: false });
  });
  it("Nike unisex was bare (old charts needed an exact gender) and now converts", () => {
    expect(legacyChartLookup("Nike", "unisex", "9")).toBeNull();
    expect(planSize({ brand: "Nike", gender: "unisex", sizeUs: "US M 9", sizeEu: null })).toMatchObject({ bare: true, proposed: "42.5", source: "chart" });
  });
  it("the other supplier's EU wins, and a brand without chart stays without EU", () => {
    expect(planSize({ brand: "Li-Ning", gender: "men", sizeUs: "US M 9", sizeEu: "9", otherSupplierEu: "42 2/3" })).toMatchObject({ proposed: "42 2/3", source: "other_supplier" });
    expect(planSize({ brand: "Li-Ning", gender: "men", sizeUs: "US M 9", sizeEu: "9" })).toMatchObject({ proposed: null, source: "none" });
  });
  it("letter and kids sizes are not bare", () => {
    expect(planSize({ brand: "Li-Ning", gender: "men", sizeUs: "M", sizeEu: null }).bare).toBe(false);
    expect(planSize({ brand: "Nike", gender: "kids", sizeUs: "US 4Y", sizeEu: null }).bare).toBe(false);
  });
  it("ambiguous GTINs are dropped", () => {
    const m = crossEuByGtin([{ gtin: "0123", eu: "38" }, { gtin: "123", eu: "38" }, { gtin: "456", eu: "38" }, { gtin: "456", eu: "39" }]);
    expect(m.get("123")).toBe("38");
    expect(m.has("456")).toBe(false);
  });
});

describe("option renames never make two equal sizes", () => {
  it("renames bare values, skips a collision and a size without EU", () => {
    const values = [{ id: "1", name: "6" }, { id: "2", name: "7" }, { id: "3", name: "39" }, { id: "4", name: "9" }, { id: "5", name: "42" }];
    const plan = planOptionRenames(values, new Map<string, string | null>([["6", "38"], ["7", "39"], ["9", null]]));
    expect(plan.renames).toEqual([{ id: "1", from: "6", to: "38" }]);
    expect(plan.skipped.map((s) => s.from)).toEqual(["7", "9"]);
  });
  it("runs twice without change (idempotent)", () => {
    expect(planOptionRenames([{ id: "1", name: "38" }], new Map([["6", "38"]])).renames).toEqual([]);
  });
});
