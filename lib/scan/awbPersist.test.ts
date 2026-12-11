import { describe, expect, it, vi } from "vitest";
import { gtinVariants, isPersistableAwbShape, isPersistableScannedAwb } from "./awbPersist";

const unknown = async () => false;
const known = async () => true;

describe("only a real carrier number is stored as the StockX AWB", () => {
  it("keeps carrier numbers, a FedEx 12-digit number with a valid GTIN check digit included", async () => {
    for (const c of ["1Z999AA10123456784", "1234567890", "996012345678901234", "JJD0001234567890", "195866123458"]) {
      expect(await isPersistableScannedAwb(c, {}, unknown), c).toBe(true);
    }
  });

  it("refuses a barcode the catalogue knows, the GTIN path, a non-StockX tracking, SKUs and short codes", async () => {
    const lookup = vi.fn(known);
    expect(await isPersistableScannedAwb("4006381333931", {}, lookup)).toBe(false);
    expect(lookup).toHaveBeenCalledWith(expect.arrayContaining(["4006381333931", "04006381333931"]));
    expect(await isPersistableScannedAwb("1Z999AA10123456784", { gtinFulfill: true }, unknown)).toBe(false);
    expect(await isPersistableScannedAwb("1Z999AA10123456784", { persistAwb: false }, unknown)).toBe(false);
    expect(isPersistableAwbShape("DZ5485-612")).toBe(false);
    expect(isPersistableAwbShape("ABC123")).toBe(false);
    expect(isPersistableAwbShape("")).toBe(false);
    expect(isPersistableAwbShape(null)).toBe(false);
  });

  it("asks the catalogue only for numeric codes of a barcode length, and keeps the code when it cannot be read", async () => {
    const lookup = vi.fn(known);
    expect(await isPersistableScannedAwb("1Z999AA10123456784", {}, lookup)).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(
      await isPersistableScannedAwb("195866123458", {}, async () => {
        throw new Error("db down");
      })
    ).toBe(true);
    expect(gtinVariants("0195866123458")).toEqual(expect.arrayContaining(["0195866123458", "195866123458", "00195866123458"]));
    expect(gtinVariants("1Z999")).toEqual([]);
  });
});
