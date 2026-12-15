import { describe, expect, it } from "vitest";
import { parseNumber, resolveGalaxusRowPriceExVat } from "./offerRowPrice";

describe("final Galaxus price of the elected row, without any warehouse price", () => {
  it("a manual lock is published as it is (also a Decimal-like value)", () => {
    const price = resolveGalaxusRowPriceExVat({
      variant: { manualLock: true, manualPrice: { toString: () => "69.5" }, supplierVariantId: "stx_1" },
      providerKey: "STX_1",
      sellPriceExVat: 225,
    });
    expect(price).toBe(69.5);
  });

  it("no lock: the margin-adjusted sell price goes through the channel rule, positive and finite", () => {
    const price = resolveGalaxusRowPriceExVat({ variant: { supplierVariantId: "ner_1" }, providerKey: "NER_1", sellPriceExVat: 120 });
    expect(Number.isFinite(price)).toBe(true);
    expect(price).toBeGreaterThan(0);
  });

  it("no usable price: not finite or not positive, so the caller skips it and our pair wins", () => {
    const price = resolveGalaxusRowPriceExVat({ variant: {}, providerKey: "X", sellPriceExVat: Number.NaN });
    expect(Number.isFinite(price) && price > 0).toBe(false);
    expect(parseNumber(null)).toBeNull();
  });
});
