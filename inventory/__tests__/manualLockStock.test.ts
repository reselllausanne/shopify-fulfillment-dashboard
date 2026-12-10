import { describe, expect, it } from "vitest";

import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { resolveBaseStock, resolveInventoryAvailableStock } from "@/inventory/availableStock";

describe("resolveManualLockStock", () => {
  it("returns null when the row is not locked", () => {
    expect(resolveManualLockStock({ manualLock: false, manualStock: 3, supplierVariantId: "stx_a" })).toBeNull();
  });

  it("uses manualStock when set", () => {
    expect(resolveManualLockStock({ manualLock: true, manualStock: 3, supplierVariantId: "stx_a" })).toBe(3);
    expect(resolveManualLockStock({ manualLock: true, manualStock: 0, supplierVariantId: "stx_a" })).toBe(0);
    expect(resolveManualLockStock({ manualLock: true, manualStock: -2, supplierVariantId: "stx_a" })).toBe(0);
  });

  it("locked StockX row without manualStock publishes 0, never the StockX ask count", () => {
    expect(resolveManualLockStock({ manualLock: true, manualStock: null, supplierVariantId: "stx_a" })).toBe(0);
    expect(resolveManualLockStock({ manualLock: true, manualStock: null, providerKey: "STX_123" })).toBe(0);
  });

  it("locked non-StockX row without manualStock keeps the supplier stock", () => {
    expect(resolveManualLockStock({ manualLock: true, manualStock: null, supplierVariantId: "the_1" })).toBeNull();
  });
});

describe("resolveBaseStock with a manual lock", () => {
  it("never returns StockX stock for a locked StockX row without manualStock", () => {
    expect(resolveBaseStock({ supplierVariantId: "stx_a", manualLock: true, manualStock: null, stock: 12 })).toBe(0);
    expect(
      resolveInventoryAvailableStock({ supplierVariantId: "stx_a", manualLock: true, manualStock: null, stock: 12 })
    ).toBe(0);
  });

  it("keeps manualStock and unlocked behaviour", () => {
    expect(resolveBaseStock({ supplierVariantId: "stx_a", manualLock: true, manualStock: 2, stock: 12 })).toBe(2);
    expect(resolveBaseStock({ supplierVariantId: "stx_a", manualLock: false, manualStock: null, stock: 12 })).toBe(12);
    expect(resolveBaseStock({ supplierVariantId: "the_1", manualLock: true, manualStock: null, stock: 7 })).toBe(7);
  });
});
