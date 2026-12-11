import { describe, expect, it } from "vitest";
import { directNeedsPopup, mapDirectOpenUnits, normalizeDirectSelection, packingEntryFromMatch, packingSessionPayload, shopifyScanIdempotencyKey } from "./units";

describe("scan engine pieces shared by /scan and the packing desk", () => {
  it("asks which pairs go in the parcel only for a multi-pair order", () => {
    expect(directNeedsPopup(null, [{ remainingQuantity: 1 }])).toBe(false);
    expect(directNeedsPopup(null, [{ remainingQuantity: 1 }, { remainingQuantity: 1 }])).toBe(true);
    expect(directNeedsPopup(null, [{ remainingQuantity: 2 }])).toBe(true);
    expect(directNeedsPopup(null, [], 2)).toBe(true);
    expect(directNeedsPopup({ requiresPopup: false }, [{ remainingQuantity: 1 }, { remainingQuantity: 1 }])).toBe(false);
    expect(directNeedsPopup({ requiresPopup: true }, [{ remainingQuantity: 1 }])).toBe(true);
    expect(directNeedsPopup(null, [{ remainingQuantity: 1 }, { remainingQuantity: 0 }])).toBe(false);
  });

  it("lists the open units with the scanned line marked, or the scanned line alone", () => {
    const units = mapDirectOpenUnits([{ lineItemId: "A", title: "Dunk", remainingQuantity: 1, variantTitle: "42" }, { lineItemId: "B", title: "", remainingQuantity: 0 }], "A", { title: "Item", remainingQuantity: 1 }, { sizeFromVariantTitle: true });
    expect(units).toEqual([{ lineId: "A", title: "Dunk", remainingQuantity: 1, isScannedLine: true, size: "42", procurement: [] }]);
    expect(mapDirectOpenUnits([], "Z", { title: "Jordan", remainingQuantity: 2 })).toEqual([{ lineId: "Z", title: "Jordan", remainingQuantity: 2, isScannedLine: true }]);
  });

  it("normalizes a selection", () => {
    expect(normalizeDirectSelection([{ lineId: " a ", quantity: 1.7 }, { lineId: "", quantity: 1 }, { lineId: "b", quantity: 0 }])).toEqual([{ lineId: "a", quantity: 1 }]);
    expect(normalizeDirectSelection({ lineId: "x", quantity: 0 })).toEqual([{ lineId: "x", quantity: 1 }]);
    expect(normalizeDirectSelection(undefined)).toEqual([]);
  });

  it("keys a Shopify fulfillment by AWB, line and sorted units", () => {
    expect(shopifyScanIdempotencyKey("1zabc", "9", [])).toBe("scan:1ZABC:9:1");
    expect(shopifyScanIdempotencyKey("1zabc", "9", [{ lineItemId: "b", quantity: 1 }, { lineItemId: "a", quantity: 2 }])).toBe("scan:1ZABC:9:ax2+bx1");
  });

  it("stores a carton pair the way /scan always did", () => {
    const e = packingEntryFromMatch("CODE", { galaxusOrderId: "G", galaxusOrderDbId: "g", orderDate: "2026-12-01", lineId: "L", lineNumber: 1, unitIndex: 0, supplierPid: "P", resolvedVia: "gtin" }, "2026-12-11T10:00:00.000Z");
    expect(e).toMatchObject({ boxKey: "legacy", boxLabel: "Unknown warehouse", gtin: null, physicalDeliveryNoteRequired: false, shipToKnown: false });
    expect(packingSessionPayload([e])).toEqual([{ galaxusOrderId: "G", galaxusOrderLineId: "L", unitIndex: 0, supplierPid: "P", gtin: null, scanCode: "CODE" }]);
  });
});
