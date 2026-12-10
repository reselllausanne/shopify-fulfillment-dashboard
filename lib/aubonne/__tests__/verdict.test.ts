import { describe, expect, it } from "vitest";
import {
  aubonneVerdict,
  demandTier,
  emptyDemand,
  nikeModelCode,
  parseScanCode,
  resaleFromStockx,
  type Demand,
} from "@/lib/aubonne/verdict";

const demand = (d: Partial<Demand>): Demand => ({ ...emptyDemand(), ...d });

describe("resale value", () => {
  it("uses the locked Galaxus formula: Jordan 3 Laser at StockX 191.51", () => {
    const r = resaleFromStockx(191.51);
    // (191.51 + 1.6) / 0.877 = 220.20 ex VAT; × 0.977 − 1.6 = 213.53 left for us.
    expect(r.sellExVatChf).toBeCloseTo(220.2, 1);
    expect(r.netRevenueChf).toBeCloseTo(213.53, 1);
  });

  it("has no value without a StockX price", () => {
    expect(resaleFromStockx(null).netRevenueChf).toBeNull();
    expect(resaleFromStockx(0).netRevenueChf).toBeNull();
  });
});

describe("demand tiers", () => {
  it("ranks a waiting order first, then our sales from size to brand", () => {
    expect(demandTier(demand({ openOrders: 1 }))).toBe("COMMANDE");
    expect(demandTier(demand({ sizeSales: 1 }))).toBe("FORTE");
    expect(demandTier(demand({ styleSales: 2 }))).toBe("FORTE");
    expect(demandTier(demand({ styleSales: 1 }))).toBe("MOYENNE");
    expect(demandTier(demand({ modelSales: 2 }))).toBe("MOYENNE");
    expect(demandTier(demand({ modelSales: 1 }))).toBe("FAIBLE");
    expect(demandTier(demand({ brandSales: 25 }))).toBe("FAIBLE");
    expect(demandTier(demand({ brandSales: 3 }))).toBe("AUCUNE");
  });
});

describe("verdict", () => {
  const resale = resaleFromStockx(191.51); // sell 220.20, net 213.53

  it("without a tag price, gives the highest price that still pays", () => {
    const v = aubonneVerdict({ resale, demand: demand({ sizeSales: 1 }) });
    expect(v.code).toBe("PRIX");
    // FORTE: max(20, 15 % × 220.20 = 33.03) → 213.53 − 33.03 = 180.5 → 180
    expect(v.maxBuyChf).toBe(180);
    expect(v.title).toContain("180");
  });

  it("buys a selling pair well under the max", () => {
    const v = aubonneVerdict({ resale, demand: demand({ sizeSales: 2, styleSales: 4 }), tagPriceChf: 130 });
    expect(v.code).toBe("ACHETER");
    expect(v.profitChf).toBeCloseTo(83.53, 1);
  });

  it("says potential, not buy, for a model we never sold even with a big margin", () => {
    const v = aubonneVerdict({ resale, demand: demand({ brandSales: 2 }), tagPriceChf: 100 });
    expect(v.code).toBe("POTENTIEL");
    expect(v.maxBuyChf).toBeNull();
  });

  it("refuses a pair priced like StockX", () => {
    const v = aubonneVerdict({ resale, demand: demand({ sizeSales: 3 }), tagPriceChf: 195 });
    expect(v.code).toBe("NON");
    expect(v.reasons.join(" ")).toContain("Plus cher que sur StockX");
  });

  it("buys for a waiting order as long as the order's revenue is beaten", () => {
    // Galaxus 215065300: sold 187 CHF ex VAT → about 181 CHF left after saldo and box.
    const v = aubonneVerdict({ resale, demand: demand({ openOrders: 1, openOrderNetChf: 181 }), tagPriceChf: 170 });
    expect(v.code).toBe("ACHETER");
    expect(v.title).toContain("commande");
    expect(v.maxBuyChf).toBe(176);
  });

  it("refuses when the resale price is unknown", () => {
    const v = aubonneVerdict({ resale: resaleFromStockx(null), demand: demand({ sizeSales: 5 }), tagPriceChf: 50 });
    expect(v.code).toBe("NON");
    expect(v.title).toContain("Pas de prix");
  });
});

describe("scan codes", () => {
  it("reads box barcodes and Nike style codes", () => {
    expect(parseScanCode("00198967960793")).toEqual({ kind: "gtin", gtin: "198967960793" });
    expect(parseScanCode("0198967960793")).toEqual({ kind: "gtin", gtin: "198967960793" });
    expect(parseScanCode("ja1369-001")).toEqual({ kind: "style", style: "JA1369-001" });
    expect(parseScanCode("JA1369 001")).toEqual({ kind: "style", style: "JA1369-001" });
    expect(parseScanCode("DD1391100")).toEqual({ kind: "style", style: "DD1391-100" });
    expect(parseScanCode("314192-009")).toEqual({ kind: "style", style: "314192-009" });
    expect(parseScanCode("hello")).toBeNull();
  });

  it("splits model and colourway", () => {
    expect(nikeModelCode("JA1369-001")).toBe("JA1369");
    expect(nikeModelCode("314192-009")).toBe("314192");
    expect(nikeModelCode("nope")).toBeNull();
  });
});
