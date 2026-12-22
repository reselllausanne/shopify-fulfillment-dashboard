import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { ownDataByGtin, ownDataByText, ownSize, ownStyle, splitNameSize } from "./warehouseGtinEverywhere";

const sqlText = (sql: any) => (Array.isArray(sql?.strings) ? sql.strings.join("?") : String(sql));

describe("own tables: how they write names and sizes", () => {
  it("takes the size a shop glued to the name", () => {
    expect(splitNameSize("Nike Total 90 (48.5)")).toEqual({ name: "Nike Total 90", size: "48.5" });
    expect(splitNameSize("New Balance 740 Moonbeam Sea Salt (40.5)")).toEqual({ name: "New Balance 740 Moonbeam Sea Salt", size: "40.5" });
    expect(splitNameSize("Nike Dri-FIT Park III (M)")).toEqual({ name: "Nike Dri-FIT Park III", size: "M" });
    expect(splitNameSize("UGG Lowmel - Chestnut")).toEqual({ name: "UGG Lowmel - Chestnut", size: null });
  });

  it("keeps the size system as written; a bare 16–52 is European; letters stay letters", () => {
    expect(ownSize("EU 37.5")).toMatchObject({ sizeSystem: "EU", sizeLabel: "EU 37.5", sizeEu: "37.5" });
    expect(ownSize("US M 9.5")).toMatchObject({ sizeSystem: "US", sizeUs: "M 9.5", sizeEu: null });
    expect(ownSize("42 2/3")).toMatchObject({ sizeEu: "42 2/3", sizeLabel: "EU 42 2/3" });
    expect(ownSize("40,5")).toMatchObject({ sizeEu: "40.5" });
    expect(ownSize("9")).toMatchObject({ sizeSystem: null, sizeLabel: "9", sizeEu: null });
    expect(ownSize("XL")).toMatchObject({ sizeSystem: null, sizeLabel: "XL" });
    expect(ownSize(null)).toMatchObject({ sizeLabel: null });
  });

  it("reads the brand style in a sku, never a channel key or an id", () => {
    expect(ownStyle("IF4098-084-38")).toBe("IF4098-084");
    expect(ownStyle("553558-161-40")).toBe("553558-161");
    expect(ownStyle("HQ2851-100")).toBe("HQ2851-100");
    expect(ownStyle("STX_198480920366")).toBeNull();
    expect(ownStyle("NER_0198959372184")).toBeNull();
    expect(ownStyle("32f98c19-64ff-41fb-983f-250914804239")).toBeNull();
  });
});

describe("ownDataByGtin", () => {
  it("asks every table at once and completes the sized answer with the others (brand, photo, style)", async () => {
    const run = vi.fn(async (sql: any) => {
      const q = sqlText(sql);
      if (q.includes('"GalaxusOrderLine"')) return [{ name: "Nike Total 90 (48.5)", brand: null, size: null, sku: "STX_198480920366", imageUrl: null, gtin: "198480920366", supplierVariantId: null }];
      if (q.includes('"AubonneStoreStock"')) return [{ name: "Nike Total 90 3 White Gym Red", brand: null, size: null, sku: "HQ2851-100", imageUrl: "https://img/x.jpg", gtin: "00198480920366", supplierVariantId: null }];
      return [];
    });
    const found = await ownDataByGtin("198480920366", run as any);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ origin: "Commande Galaxus", name: "Nike Total 90", sizeEu: "48.5", styleCode: "HQ2851-100", imageUrl: "https://img/x.jpg", gtin: "198480920366" });
  });

  it("a StockX purchase names the supplier variant (exact size, links its other barcodes at creation)", async () => {
    const run = vi.fn(async (sql: any) =>
      sqlText(sql).includes('"StxPurchaseUnit"')
        ? [{ name: "Nike Infinity Golf Next Nature", brand: "Nike", size: "EU 37.5", sku: "FN0555-104", imageUrl: null, gtin: "198727418960", supplierVariantId: "stx_1" }]
        : []
    );
    const [c] = await ownDataByGtin("198727418960", run as any);
    expect(c).toMatchObject({ source: "SUPPLIER_VARIANT", supplierVariantId: "stx_1", brand: "Nike", sizeEu: "37.5", origin: "Achat StockX" });
  });

  it("a slow or broken table never empties the answer of the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const run = vi.fn(async (sql: any) => {
      const q = sqlText(sql);
      if (q.includes('"OrderBookUnit"')) throw new Error("statement timeout");
      if (q.includes('"StxPurchaseUnit"')) return new Promise<never>(() => undefined);
      if (q.includes('"DecathlonOrderLine"')) return [{ name: "Unisex beanie The North Face Dock Worker Recycled Red", brand: null, size: null, sku: null, imageUrl: null, gtin: "197803989882", supplierVariantId: null }];
      return [];
    });
    const found = await ownDataByGtin("197803989882", run as any);
    expect(found[0]).toMatchObject({ origin: "Commande Decathlon", name: "Unisex beanie The North Face Dock Worker Recycled Red" });
  }, 10_000);

  it("nothing anywhere → []", async () => {
    expect(await ownDataByGtin("4006381333931", (async () => []) as any)).toEqual([]);
  });
});

describe("ownDataByText", () => {
  it("lists every size we met with its own barcode, one per barcode", async () => {
    const run = vi.fn(async (sql: any) =>
      sqlText(sql).includes('"AubonneStoreStock"')
        ? [
            { name: "Nike Quest 6 Black Iron Grey White", brand: null, size: "EU 47.5", sku: "FD6033-001", imageUrl: null, gtin: "00197597076348", supplierVariantId: null },
            { name: "Nike Quest 6 Black Iron Grey White", brand: null, size: "EU 42", sku: "FD6033-001", imageUrl: null, gtin: "00197597076270", supplierVariantId: null },
            { name: "Nike Quest 6 Black Iron Grey White", brand: null, size: "EU 42", sku: "FD6033-001", imageUrl: null, gtin: "197597076270", supplierVariantId: null },
          ]
        : []
    );
    const found = await ownDataByText("quest 6", run as any);
    expect(found.map((c) => c.sizeEu)).toEqual(["47.5", "42"]);
    expect(found[0]).toMatchObject({ styleCode: "FD6033-001", origin: "Stock Aubonne" });
  });

  it("too short a query asks nothing", async () => {
    const run = vi.fn(async () => []);
    expect(await ownDataByText("a", run as any)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});
