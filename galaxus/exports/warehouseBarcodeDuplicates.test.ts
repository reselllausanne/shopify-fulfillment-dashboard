import { describe, expect, it } from "vitest";
import { providerKeyBarcode, warehouseBarcodeDuplicateKeys } from "./warehouseBarcodeDuplicates";

describe("warehouseBarcodeDuplicateKeys", () => {
  it("leaves out another key carrying the barcode of an in-stock WHS_ row, whatever the leading zeros", () => {
    const keys = ["WHS_4066749562557", "STX_4066749562557", "STX_04066749562557", "STX_195748741398", "NER_196214145153"];
    expect(warehouseBarcodeDuplicateKeys(keys, new Set(["WHS_4066749562557"]))).toEqual(["STX_4066749562557", "STX_04066749562557"]);
  });

  it("a WHS_ row without pairs, or not in the files, takes nothing: the other key carries the barcode", () => {
    expect(warehouseBarcodeDuplicateKeys(["WHS_019649507689", "STX_019649507689"], new Set())).toEqual([]);
    expect(warehouseBarcodeDuplicateKeys(["STX_019649507689"], new Set(["WHS_019649507689"]))).toEqual([]);
  });

  it("reads the barcode of a key", () => {
    expect(providerKeyBarcode("TUS_0196214145450")).toBe("196214145450");
    expect(providerKeyBarcode("NER_0000000001006")).toBe("1006");
    expect(providerKeyBarcode("STX_abc")).toBeNull();
  });
});
