import { describe, expect, it } from "vitest";
import { isPersistableScannedAwb } from "./awbPersist";

describe("only a real carrier number is stored as the StockX AWB", () => {
  it("keeps carrier numbers", () => {
    expect(isPersistableScannedAwb("1Z999AA10123456784")).toBe(true);
    expect(isPersistableScannedAwb("1234567890")).toBe(true); // DHL 10 digits
    expect(isPersistableScannedAwb("996012345678901234")).toBe(true); // Swiss Post 18 digits
    expect(isPersistableScannedAwb("JJD0001234567890")).toBe(true);
  });

  it("refuses product barcodes, the GTIN path, SKUs and short codes", () => {
    expect(isPersistableScannedAwb("4006381333931")).toBe(false); // EAN-13
    expect(isPersistableScannedAwb("195866123458")).toBe(false); // UPC-A
    expect(isPersistableScannedAwb("96385074")).toBe(false); // EAN-8
    expect(isPersistableScannedAwb("1Z999AA10123456784", { gtinFulfill: true })).toBe(false);
    expect(isPersistableScannedAwb("DZ5485-612")).toBe(false);
    expect(isPersistableScannedAwb("ABC123")).toBe(false);
    expect(isPersistableScannedAwb("")).toBe(false);
    expect(isPersistableScannedAwb(null)).toBe(false);
  });
});
