import { describe, expect, it } from "vitest";
import cases from "@/portable_product_upsert/size_cases.json";
import { FALLBACK_SIZE_CHARTS } from "../sizeCharts";
import { isBareNumericSize, resolveEuSize } from "../sizeResolve";
import { pickPersistedKickdbSizes } from "../extract";

type ResolveCase = { name: string; brand?: string; gender?: string; us?: string; stockxEu?: string; otherSupplierEu?: string; expect: { eu: string | null; source: string } };

describe("shared size cases (same file as test_size_resolution.py)", () => {
  for (const c of (cases as { resolve: ResolveCase[] }).resolve) {
    it(c.name, () => {
      expect(resolveEuSize({ stockxEu: c.stockxEu, otherSupplierEu: c.otherSupplierEu, brand: c.brand, gender: c.gender, us: c.us })).toEqual(c.expect);
    });
  }
  for (const c of (cases as { bareNumeric: { label: string; expect: boolean }[] }).bareNumeric) {
    it(`bare numeric: ${c.label}`, () => expect(isBareNumericSize(c.label)).toBe(c.expect));
  }
});

describe("one chart file for every reader", () => {
  it("the legacy TS table comes from size_charts.json and keeps the old brands", () => {
    const brands = new Set(FALLBACK_SIZE_CHARTS.map((c) => c.brand));
    for (const b of ["Nike", "adidas", "Air Jordan", "ASICS", "UGG", "New Balance", "Saucony", "Dr. Martens", "Hoka", "On Running"]) expect(brands.has(b)).toBe(true);
    const saucony = FALLBACK_SIZE_CHARTS.find((c) => c.brand === "Saucony" && c.gender === "youth");
    expect(saucony?.sizes.US[0]).toBe("12.5");
  });
});

describe("KicksDB sizes stored in the database", () => {
  it("never stores a US number as the EU size", () => {
    expect(pickPersistedKickdbSizes({ size: "6", size_type: "us m" })).toEqual({ sizeEu: null, sizeUs: "6" });
  });
  it("converts through the chart when the brand is known", () => {
    expect(pickPersistedKickdbSizes({ size: "6", size_type: "us m" }, { brand: "Dr. Martens", gender: "men" })).toEqual({ sizeEu: "38", sizeUs: "6" });
    expect(pickPersistedKickdbSizes({ sizes: [{ type: "us m", size: "US M 6" }] }, { brand: "Dr. Martens", gender: "men" }).sizeEu).toBe("38");
  });
  it("keeps a plain EU number and a typed EU size", () => {
    expect(pickPersistedKickdbSizes({ size: "40" }).sizeEu).toBe("40");
    expect(pickPersistedKickdbSizes({ size: "9" }).sizeEu).toBeNull();
    expect(pickPersistedKickdbSizes({ size_eu: "EU 42" }).sizeEu).toBe("42");
  });
});
