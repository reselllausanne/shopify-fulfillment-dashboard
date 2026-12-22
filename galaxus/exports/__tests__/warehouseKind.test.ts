import { describe, expect, it } from "vitest";
import { classifyGalaxusProductKind, warehouseKindFromType } from "@/galaxus/exports/productClassification";
import { galaxusCategoryPathForKind } from "@/galaxus/exports/galaxusCategoryPaths";

describe("warehouse rows name their kind", () => {
  it("kind:<kind> is read for the warehouse supplier only, and only when the kind exists", () => {
    expect(warehouseKindFromType("kind:fidget_toy")).toBe("fidget_toy");
    expect(warehouseKindFromType("kind:nope")).toBeNull();
    expect(warehouseKindFromType("kind:unknown")).toBeNull();
    expect(warehouseKindFromType("Card Games")).toBeNull();
    expect(classifyGalaxusProductKind({ title: "NeeDoh Nice Ice Baby", brand: "NeeDoh", supplierKey: "whs", supplierProductType: "kind:fidget_toy" })).toBe("fidget_toy");
    expect(classifyGalaxusProductKind({ title: "Meta Quest 3", brand: "Meta", supplierKey: "whs", supplierProductType: "kind:vr_headset" })).toBe("vr_headset");
    expect(galaxusCategoryPathForKind("fidget_toy", "whs")).toBe("Spielzeug > Fidget Toys");
  });
});
