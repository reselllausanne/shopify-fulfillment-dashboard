import { afterEach, describe, expect, it } from "vitest";
import { accumulateBestCandidates, isBetterRankable } from "@/galaxus/exports/gtinSelection";
import { feedSupplierAllowlist, feedSupplierBlocklist } from "@/galaxus/exports/trmExport";
import { galaxusAssortmentBlockReason } from "@/galaxus/exports/assortmentPolicy";
import { shouldForceGalaxusStockZero } from "@/galaxus/exports/feedEligibility";
import { isWarehouseSupplier, warehouseProviderKey, warehouseSupplierVariantId } from "@/galaxus/exports/warehouseSupplier";
import { otherSupplier } from "@/lib/orderbook/feeders/common";

const GTIN = "196149312347";

function mapping(prefix: string, price: number, stock: number) {
  const svId = prefix === "whs" ? warehouseSupplierVariantId(GTIN) : `${prefix}_${GTIN}`;
  const providerKey = prefix === "whs" ? warehouseProviderKey(GTIN) : `${prefix.toUpperCase()}_${GTIN}`;
  return {
    gtin: GTIN,
    supplierVariantId: svId,
    supplierKey: prefix,
    providerKey,
    supplierVariant: {
      supplierVariantId: svId,
      providerKey,
      supplierProductName: "Nike Dunk Low",
      supplierBrand: "Nike",
      sourceImageUrl: "https://img/x.jpg",
      hostedImageUrl: "https://img/x.jpg",
      price,
      stock,
      gtin: GTIN,
    },
  };
}

describe("warehouse supplier (WHS_)", () => {
  afterEach(() => {
    delete process.env.WAREHOUSE_GALAXUS_ALL_GOODS;
    delete process.env.GALAXUS_FASHION_ONLY;
    delete process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST;
  });

  it("keys", () => {
    expect(warehouseSupplierVariantId(GTIN)).toBe(`whs:${GTIN}`);
    expect(warehouseProviderKey(GTIN)).toBe(`WHS_${GTIN}`);
    expect(isWarehouseSupplier({ providerKey: `WHS_${GTIN}` })).toBe(true);
    expect(isWarehouseSupplier({ supplierVariantId: `whs:${GTIN}` })).toBe(true);
    expect(isWarehouseSupplier({ supplierKey: "stx", providerKey: `STX_${GTIN}` })).toBe(false);
  });

  it("an in-stock warehouse row wins the barcode over a cheaper in-stock row; out of stock it gives way", () => {
    const wh = { sellPriceExVat: 200, stock: 1, updatedAtMs: 1, warehouse: true };
    const other = { sellPriceExVat: 100, stock: 5, updatedAtMs: 2 };
    expect(isBetterRankable(wh, other, true)).toBe(true);
    expect(isBetterRankable(other, wh, true)).toBe(false);
    expect(isBetterRankable({ ...wh, stock: 0 }, other, true)).toBe(false);
  });

  it("an empty warehouse row never takes a barcode, even cheaper than a sold-out row (the squishy STX key stays)", () => {
    const emptyWh = { sellPriceExVat: 33, stock: 0, updatedAtMs: 9, warehouse: true };
    const soldOutStx = { sellPriceExVat: 56, stock: 0, updatedAtMs: 1 };
    for (const preferInStock of [true, false]) {
      expect(isBetterRankable(emptyWh, soldOutStx, preferInStock)).toBe(false);
      expect(isBetterRankable(soldOutStx, emptyWh, preferInStock)).toBe(true);
    }
    // Two empty warehouse rows: the usual order (price).
    expect(isBetterRankable(emptyWh, { ...emptyWh, sellPriceExVat: 40 }, true)).toBe(true);
  });

  it("stock/price files: a WHS_ row Galaxus has no product for yet stays out, the barcode keeps its other offer", () => {
    const rows = [mapping("whs", 150, 2), mapping("stx", 120, 0)];
    const excluded: string[] = [];
    const pending = new Map();
    accumulateBestCandidates(rows, pending, {
      preferInStock: true,
      requireImage: false,
      publishableWarehouseKeys: new Set(),
      onExclude: (e: { reason: string }) => excluded.push(e.reason),
    } as any);
    expect(pending.get(GTIN)?.providerKey).toBe(`STX_${GTIN}`);
    expect(excluded).toContain("WAREHOUSE_PRODUCT_PENDING");

    const sent = new Map();
    accumulateBestCandidates(rows, sent, { preferInStock: true, requireImage: false, publishableWarehouseKeys: new Set([`WHS_${GTIN}`]) } as any);
    expect(sent.get(GTIN)?.providerKey).toBe(`WHS_${GTIN}`);

    const product = new Map();
    accumulateBestCandidates(rows, product, { preferInStock: true, requireImage: false });
    expect(product.get(GTIN)?.providerKey).toBe(`WHS_${GTIN}`);
  });

  it("supplier lists written before the warehouse existed never hide it", () => {
    expect(feedSupplierAllowlist("stx,ner")).toEqual(["stx", "ner", "whs"]);
    expect(feedSupplierAllowlist("")).toEqual([]);
    expect(feedSupplierBlocklist("golden,whs,snl")).toEqual(["golden", "snl"]);
  });

  it("the positive-stock allowlist never zeroes our shelf", () => {
    process.env.GALAXUS_STOCK_POSITIVE_ALLOWLIST = "stx,ner";
    expect(shouldForceGalaxusStockZero({ supplierKey: "the", providerKey: `THE_${GTIN}`, supplierVariantId: `the_${GTIN}` })).toBe(true);
    expect(shouldForceGalaxusStockZero({ supplierKey: "whs", providerKey: `WHS_${GTIN}`, supplierVariantId: `whs:${GTIN}` } as any)).toBe(false);
  });

  it("WAREHOUSE_GALAXUS_ALL_GOODS lifts « fashion only » for our shelf only", () => {
    process.env.GALAXUS_FASHION_ONLY = "1";
    const card = { title: "Pokémon TCG Scarlet & Violet 151 Booster Box", brand: "Pokémon" };
    expect(galaxusAssortmentBlockReason({ providerKey: `WHS_${GTIN}`, ...card })).not.toBeNull();
    process.env.WAREHOUSE_GALAXUS_ALL_GOODS = "1";
    expect(galaxusAssortmentBlockReason({ providerKey: `WHS_${GTIN}`, ...card })).toBeNull();
    expect(galaxusAssortmentBlockReason({ providerKey: `STX_${GTIN}`, ...card })).not.toBeNull();
  });

  it("a Galaxus line on WHS_ is our shelf: no outside supplier", () => {
    expect(otherSupplier({ providerKey: `WHS_${GTIN}`, supplierPid: null, supplierVariantId: `whs:${GTIN}` })).toBeNull();
    expect(otherSupplier({ providerKey: `NER_${GTIN}`, supplierPid: null, supplierVariantId: null })).toBe("NER");
  });
});

describe("Galaxus order line on WHS_", () => {
  it("is our shelf: never a StockX buy, shown as warehouse stock", async () => {
    const { galaxusLineWarehouseStockHint, isGalaxusStxSupplierLine } = await import("@/galaxus/warehouse/lineInventorySource");
    const line = { providerKey: `WHS_${GTIN}`, supplierPid: `WHS_${GTIN}`, supplierSku: "DD1391-100", gtin: GTIN };
    expect(galaxusLineWarehouseStockHint(line)).toBe("WAREHOUSE");
    expect(isGalaxusStxSupplierLine(line)).toBe(false);
    expect(galaxusLineWarehouseStockHint({ providerKey: `STX_${GTIN}`, supplierPid: `STX_${GTIN}` })).toBeNull();
  });
});
