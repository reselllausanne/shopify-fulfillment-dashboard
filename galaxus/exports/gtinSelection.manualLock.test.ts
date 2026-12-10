import { describe, expect, it } from "vitest";
import { accumulateBestCandidates } from "@/galaxus/exports/gtinSelection";

const GTIN = "4067892061461";
function mapping(
  prefix: string,
  price: number,
  stock: number,
  lock?: { manualLock: boolean; manualStock: number | null }
) {
  const svId = `${prefix}_${GTIN}`;
  return {
    gtin: GTIN,
    supplierVariantId: svId,
    supplierKey: prefix,
    supplierVariant: {
      supplierVariantId: svId,
      providerKey: svId.toUpperCase(),
      supplierProductName: "adidas Samba OG",
      supplierBrand: "adidas",
      sourceImageUrl: "https://img/x.jpg",
      hostedImageUrl: "https://img/x.jpg",
      price,
      stock,
      gtin: GTIN,
      manualLock: lock?.manualLock ?? false,
      manualStock: lock?.manualStock ?? null,
    },
  };
}

describe("accumulateBestCandidates with manual locks", () => {
  it("a locked NER row with manualStock=0 loses to the in-stock StockX sibling", () => {
    const best = new Map();
    accumulateBestCandidates(
      [mapping("ner", 127, 40, { manualLock: true, manualStock: 0 }), mapping("stx", 122.9, 3)],
      best,
      { preferInStock: true, requireImage: false }
    );
    expect(best.get(GTIN)?.providerKey).toMatch(/^STX_/i);
    expect(best.get(GTIN)?.stock).toBe(3);
  });

  it("a locked StockX row without manualStock ranks as sold out", () => {
    const best = new Map();
    accumulateBestCandidates(
      [mapping("stx", 60, 5, { manualLock: true, manualStock: null }), mapping("ner", 187, 2)],
      best,
      { preferInStock: true, requireImage: false }
    );
    expect(best.get(GTIN)?.providerKey).toMatch(/^NER_/i);
  });

  it("a locked row with manualStock>0 keeps competing with that quantity", () => {
    const best = new Map();
    accumulateBestCandidates(
      [mapping("ner", 90, 0, { manualLock: true, manualStock: 2 }), mapping("stx", 122.9, 3)],
      best,
      { preferInStock: true, requireImage: false }
    );
    expect(best.get(GTIN)?.providerKey).toMatch(/^NER_/i);
    expect(best.get(GTIN)?.stock).toBe(2);
  });

  it("unlocked rows rank on raw supplier stock as before", () => {
    const best = new Map();
    accumulateBestCandidates([mapping("ner", 187, 3), mapping("stx", 60, 0)], best, {
      preferInStock: true,
      requireImage: false,
    });
    expect(best.get(GTIN)?.providerKey).toMatch(/^NER_/i);
  });
});
