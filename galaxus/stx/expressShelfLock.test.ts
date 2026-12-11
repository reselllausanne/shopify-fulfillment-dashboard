import { describe, expect, it } from "vitest";
import {
  desiredLaneForExpressShelfOrder,
  expressShelfProviderKeys,
  expressShelfPublishedStock,
  expressShelfPurchaseExVat,
  findExpressShelfLock,
  mergeExpressShelfNote,
  nextExpressShelfQty,
  readExpressShelfStandardAsks,
  resolveExpressShelfFeed,
} from "@/galaxus/stx/expressShelfLock";

describe("GTA DualSense express shelf", () => {
  it("locks 189 incl VAT to 174.84 ex VAT", () => {
    expect(expressShelfPurchaseExVat(189)).toBe(174.84);
  });

  it("matches both GTIN widths", () => {
    const black = findExpressShelfLock({ gtin: "711719072676" });
    expect(black?.slug).toContain("black");
    expect(findExpressShelfLock({ providerKey: "STX_4948872417495" })?.slug).toContain("white");
    expect(findExpressShelfLock({ providerKey: "STX_other" })).toBeNull();
  });

  it("publishes qty 2 express at the locked shelf, then standard StockX when sold out", () => {
    const express = resolveExpressShelfFeed({
      providerKey: "STX_711719072676",
      manualStock: 2,
      standardBuyPrice: 140,
      standardSuggestedRetailInclVat: 210,
    });
    expect(express).toMatchObject({ mode: "express", stock: 2, purchaseExVat: 174.84, srpInclVat: 189 });

    const sold = resolveExpressShelfFeed({
      providerKey: "STX_711719072676",
      manualStock: 0,
      standardBuyPrice: 100,
      standardSuggestedRetailInclVat: 160.5,
      standardAsks: 4,
    });
    expect(sold?.mode).toBe("standard");
    if (sold?.mode !== "standard") return;
    expect(sold.purchaseExVat).toBeGreaterThan(100);
    expect(sold.srpInclVat).toBe(160.5);
    expect(expressShelfPublishedStock(sold, { deliveryType: "express_standard", computedStock: 8 })).toBe(2);
  });

  it("stays out of the program until manualStock is set", () => {
    expect(
      resolveExpressShelfFeed({ providerKey: "STX_711719072676", manualStock: null })
    ).toBeNull();
  });

  it("caps the allocation and restores it on a return", () => {
    expect(nextExpressShelfQty(2, -1, 2)).toBe(1);
    expect(nextExpressShelfQty(1, -2, 2)).toBe(0);
    expect(nextExpressShelfQty(0, 1, 2)).toBe(1);
    expect(nextExpressShelfQty(2, 1, 2)).toBe(2);
  });

  it("direct orders buy express, warehouse orders buy standard", () => {
    expect(desiredLaneForExpressShelfOrder("direct_delivery")).toBe("EXPRESS");
    expect(desiredLaneForExpressShelfOrder("warehouse_delivery")).toBe("STANDARD");
    expect(desiredLaneForExpressShelfOrder(null)).toBeNull();
  });

  it("round-trips standard ask depth on the note", () => {
    const note = mergeExpressShelfNote(null, 6);
    expect(readExpressShelfStandardAsks(note)).toBe(6);
    expect(expressShelfProviderKeys(findExpressShelfLock({ gtin: "711719072676" })!)).toContain(
      "STX_711719072676"
    );
  });
});
