import { describe, expect, it } from "vitest";
import { planWarehouseCarrierLines, warehouseVariantIdsFor } from "./warehouseCarrierLines";
import { isWarehouseCarrierSupplierKey } from "@/galaxus/exports/warehouseCarrierKeys";

const line = (over: Partial<{ lineNumber: number; providerKey: string | null; gtin: string | null; supplierVariantId: string | null }> = {}) => ({
  lineNumber: 1,
  providerKey: "REI_4255719605428",
  gtin: "4255719605428",
  supplierVariantId: null,
  ...over,
});

describe("warehouse carrier lines (2026-12-23)", () => {
  const ctx = {
    routed48h: new Set(["REI_4255719605428"]),
    warehouseIdByBarcode: new Map([["4255719605428", "whs:4255719605428"]]),
    previous: new Map<number, string>(),
  };

  it("only REI_ and WEL_ keys are carriers", () => {
    expect(isWarehouseCarrierSupplierKey("REI_1")).toBe(true);
    expect(isWarehouseCarrierSupplierKey("wel_1")).toBe(true);
    for (const k of ["NER_1", "EXL_1", "STX_1", "WHS_1", "GLD_1", null]) expect(isWarehouseCarrierSupplierKey(k)).toBe(false);
  });

  it("a line on a carrier key published with our pair (2-day route) ships from our shelf", () => {
    expect(planWarehouseCarrierLines([line()], ctx).get(1)).toBe("whs:4255719605428");
  });

  it("the supplier's own offer (no 2-day route), a partner key or no warehouse row: the line is left alone", () => {
    expect(planWarehouseCarrierLines([line()], { ...ctx, routed48h: new Set() }).size).toBe(0);
    expect(planWarehouseCarrierLines([line({ providerKey: "NER_4255719605428" })], { ...ctx, routed48h: new Set(["NER_4255719605428"]) }).size).toBe(0);
    expect(planWarehouseCarrierLines([line()], { ...ctx, warehouseIdByBarcode: new Map() }).size).toBe(0);
  });

  it("a line once given to our shelf keeps it when the order comes again", () => {
    const plan = planWarehouseCarrierLines([line()], { ...ctx, routed48h: new Set(), previous: new Map([[1, "whs:4255719605428"]]) });
    expect(plan.get(1)).toBe("whs:4255719605428");
  });

  it("looks the warehouse row up under every barcode spelling", () => {
    expect(warehouseVariantIdsFor("019649507689")).toEqual(expect.arrayContaining(["whs:19649507689", "whs:019649507689", "whs:0019649507689", "whs:00019649507689"]));
    expect(warehouseVariantIdsFor("123")).toEqual([]);
  });
});
