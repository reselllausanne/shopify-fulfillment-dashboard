import { describe, expect, it } from "vitest";
import { shouldForceGalaxusStockZero, resolveGalaxusDirectDeliverySupported } from "@/galaxus/exports/feedEligibility";
import { resolveGalaxusSellExVatForChannel } from "@/galaxus/exports/pricing";
import { otherSupplier } from "@/lib/orderbook/feeders/common";
import { draftLot, isSupplierLotRow, lotStockDelta, matchSize, parseLots, type CatalogSize } from "./core";

const MESSAGE = `L45418700
37-5
38-5
38.5-5
40.5-10
100 pairs

L49201800
39 1/3-5
40 2/3-10-198720513969
Total-15 pairs`;

const row = (size: string, gtin: string): CatalogSize => ({ size, gtin, name: "Salomon XT-6 Shadow", brand: "Salomon", gender: "men", colorway: null, imageUrl: "https://x.test/a.jpg" });

describe("supplier message", () => {
  it("reads models, sizes, quantities, barcodes and the announced total", () => {
    const { lots, unread } = parseLots(MESSAGE);
    expect(unread).toEqual([]);
    expect(lots.map((l) => [l.sku, l.announced])).toEqual([["L45418700", 100], ["L49201800", 15]]);
    expect(lots[0].lines).toEqual([
      { size: "37", qty: 5, gtin: null }, { size: "38", qty: 5, gtin: null }, { size: "38.5", qty: 5, gtin: null }, { size: "40.5", qty: 10, gtin: null },
    ]);
    expect(lots[1].lines).toEqual([{ size: "39 1/3", qty: 5, gtin: null }, { size: "40 2/3", qty: 10, gtin: "198720513969" }]);
  });

  it("finds the size in thirds a supplier rounds, and only then", () => {
    const known = ["EU 37 1/3", "EU 38", "EU 38 2/3", "EU 40 2/3", "EU 42"];
    expect(["37", "38", "38.5", "40.5", "42", "41"].map((s) => matchSize(s, known))).toEqual(["EU 37 1/3", "EU 38", "EU 38 2/3", "EU 40 2/3", "EU 42", null]);
    expect(matchSize("40.5", ["40", "40.5", "41"])).toBe("40.5");
  });

  it("completes the lines from the catalogue and says what blocks one", () => {
    const [lot] = parseLots("L45418700\n37-5\n38-5\n41-3\n9 pairs").lots;
    const d = draftLot(lot, [row("EU 37 1/3", "198720549081"), row("37 1/3", "0198720549081"), row("EU 38", "198720549111"), row("38", "198720549128")]);
    expect(d.rows[0]).toMatchObject({ size: "37 1/3", gtin: "0198720549081", problem: null, name: "Salomon XT-6 Shadow" });
    expect(d.rows[1].problem).toMatch(/Plusieurs codes-barres/);
    expect(d.rows[2].problem).toMatch(/inconnu/);
    expect(d.warnings[0]).toMatch(/annonce 9 paires, les tailles en font 13/);
  });
});

describe("lot rows in the rest of the app", () => {
  const lot = { supplierKey: "the", supplierVariantId: "the:L45418700-42", providerKey: "THE_198720549210" };
  it("publishes the typed quantity whatever the supplier allowlist, in normal delivery (depot and direct)", () => {
    const before = process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST;
    process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST = "stx,ner";
    try {
      expect(shouldForceGalaxusStockZero(lot)).toBe(false);
      expect(shouldForceGalaxusStockZero({ supplierKey: "tus", supplierVariantId: "tus:1" })).toBe(true);
    } finally {
      if (before === undefined) delete process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST;
      else process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST = before;
    }
    expect(resolveGalaxusDirectDeliverySupported({ isStx: false, deliveryType: null })).toBe("1");
  });
  it("sends the typed price as it is, without the 10 % added to other partners", () => {
    const partners = new Set(["the", "sjr", "ner"]);
    expect(resolveGalaxusSellExVatForChannel(189, "the", partners)).toBe(189);
    expect(resolveGalaxusSellExVatForChannel(189, "sjr", partners)).toBeCloseTo(207.9, 2);
  });
  it("takes pairs down on a sale, gives them back on a release, ignores a customer return", () => {
    expect([lotStockDelta("SALE", 2), lotStockDelta("RELEASE", 2), lotStockDelta("RETURN", 2)]).toEqual([-2, 2, 0]);
  });
  it("leaves a sold pair to buy, unlike a partner who ships by itself", () => {
    expect(isSupplierLotRow(lot)).toBe(true);
    expect(otherSupplier({ providerKey: lot.providerKey, supplierPid: null, supplierVariantId: null })).toBeNull();
    expect(otherSupplier({ providerKey: "NER_198720549210", supplierPid: null, supplierVariantId: null })).toBe("NER");
  });
});
