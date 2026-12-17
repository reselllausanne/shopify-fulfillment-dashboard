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
  it("the other supplier's EU wins over the chart", () => {
    expect(planSize({ brand: "Li-Ning", gender: "men", sizeUs: "US M 9", sizeEu: "9", otherSupplierEu: "42 2/3" })).toMatchObject({ proposed: "42 2/3", source: "other_supplier" });
  });
  it("a shoe with no EU anywhere is still sold as US 9; clothing and EU numbers stay as they are", () => {
    expect(planSize({ brand: "Zzz Unknown", gender: "men", sizeUs: "US M 9", sizeEu: "9", productType: "sneakers" })).toMatchObject({ bare: true, proposed: "US 9", source: "none" });
    expect(planSize({ brand: "Zzz Unknown", gender: "men", sizeUs: "32", sizeEu: null, productType: "streetwear" })).toMatchObject({ proposed: null, source: "none" });
    expect(planSize({ brand: "Zzz Unknown", gender: "men", sizeUs: "40", sizeEu: null, productType: "sneakers" })).toMatchObject({ proposed: null, source: "none" });
  });
  it("a title from a corrected chart is renamed (Puma women US 6 was 37, is 36)", () => {
    expect(planSize({ brand: "Puma", gender: "women", sizeUs: "US W 6", sizeEu: null })).toEqual({ currentTitle: "37", bare: false, fix: true, proposed: "36", source: "chart" });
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
    expect(plan.skipped.map((s) => s.from).sort()).toEqual(["7", "9"]);
    expect(plan.twoStep).toBe(false);
  });
  it("names that shift along go through temporary names (twoStep)", () => {
    const values = [{ id: "a", name: "36" }, { id: "b", name: "37" }, { id: "c", name: "38" }];
    const plan = planOptionRenames(values, new Map<string, string | null>([["36", "35.5"], ["37", "36"], ["38", "37.5"]]));
    expect(plan.renames.map((r) => `${r.from}>${r.to}`)).toEqual(["36>35.5", "37>36", "38>37.5"]);
    expect(plan.twoStep).toBe(true);
  });
  it("a rename blocked by a value that stays also blocks the chain behind it", () => {
    const values = [{ id: "a", name: "36" }, { id: "b", name: "37" }, { id: "c", name: "35.5" }];
    // 36 -> 35.5 is blocked (35.5 stays), so 36 stays, so 37 -> 36 is blocked too.
    const plan = planOptionRenames(values, new Map<string, string | null>([["36", "35.5"], ["37", "36"]]));
    expect(plan.renames).toEqual([]);
    expect(plan.skipped.map((s) => s.from).sort()).toEqual(["36", "37"]);
  });
  it("runs twice without change (idempotent)", () => {
    expect(planOptionRenames([{ id: "1", name: "38" }], new Map([["6", "38"]])).renames).toEqual([]);
  });
});
