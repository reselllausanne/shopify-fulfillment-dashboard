import { describe, expect, it, vi } from "vitest";
import { isSharedBoxCode } from "./sharedBoxCodes";
import { linkBarcode } from "./barcodeAlias";

describe("a barcode shared by boxes of several models", () => {
  it("is known in every written form, and an ordinary one is not", () => {
    for (const c of ["192410576678", "0192410576678", " 192410576678 "]) expect(isSharedBoxCode(c)).toBe(true);
    for (const c of ["196565724137", "", null]) expect(isSharedBoxCode(c)).toBe(false);
  });
  it("is never linked to a pair", async () => {
    const $transaction = vi.fn();
    await expect(linkBarcode({ $transaction } as never, { scanned: "192410576678", orderGtin: "196565724137", name: "Lowmel" })).rejects.toThrow(/autre code-barres/);
    expect($transaction).not.toHaveBeenCalled();
  });
});
