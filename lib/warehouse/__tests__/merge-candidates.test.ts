import { describe, expect, it } from "vitest";
import { candidatesAgree, mergeSameVariant } from "../items";
import type { CatalogCandidate } from "../types";

const c = (p: Partial<CatalogCandidate>): CatalogCandidate => ({
  source: "SUPPLIER_VARIANT", gtin: "194502193077", brand: null, name: "x", styleCode: null, colorway: null,
  sizeSystem: null, sizeLabel: null, sizeEu: null, sizeUs: null, imageUrl: null, kickdbVariantId: null, supplierVariantId: null, altGtins: [], ...p,
});

describe("mergeSameVariant", () => {
  it("one shoe in StockX and two supplier feeds is one choice, StockX first, supplier link kept", () => {
    const out = mergeSameVariant([
      c({ source: "KICKDB", name: "Nike Dunk Low Retro White Black Panda (Women's)", styleCode: "DD1503-101", sizeEu: "39", sizeLabel: "EU 39", kickdbVariantId: "k1", imageUrl: "img" }),
      c({ name: "Nike Dunk Low Retro White Black Panda (Women's)", styleCode: "DD1503-101", sizeLabel: "EU 39", supplierVariantId: "s1" }),
      c({ name: "Nike Dunk Low", styleCode: "dd1503-101", sizeLabel: "39", supplierVariantId: "s2" }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: "KICKDB", kickdbVariantId: "k1", supplierVariantId: "s1", imageUrl: "img" });
    expect(candidatesAgree(out)).toBe(true);
  });
  it("keeps different styles or sizes apart", () => {
    const out = mergeSameVariant([
      c({ source: "KICKDB", styleCode: "M20324", sizeEu: "41 1/3", sizeLabel: "EU 41 1/3" }),
      c({ styleCode: "m20324", sizeLabel: "42" }),
      c({ styleCode: "HQ9282", sizeLabel: "41 1/3" }),
    ]);
    expect(out).toHaveLength(3);
  });
});
