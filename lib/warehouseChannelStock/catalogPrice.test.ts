import { describe, expect, it, vi } from "vitest";
import { FEED_ELIGIBLE_MAPPING_STATUSES } from "@/galaxus/exports/trmExport";
import { catalogPricesFromRows, loadCatalogPrices, type CatalogMappingRow } from "./catalogPrice";
import type { Query } from "./load";

/**
 * The catalogue price of a barcode = the price the Galaxus price file publishes for the elected offer. Rows with a
 * manual lock publish their manualPrice as it is (offerRowPrice: « the final price »), which keeps these numbers exact
 * without depending on the margin model; the election itself is the feed's (accumulateBestCandidates).
 */

const GTIN = "4067892061461";
const NO_SCOPE = { allowlist: "", blocklist: "" };

let n = 0;
function row(over: Partial<CatalogMappingRow> = {}): CatalogMappingRow {
  n += 1;
  const supplierKey = over.supplierKey ?? "ner";
  const gtin = over.gtin ?? GTIN;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    gtin,
    supplierKey,
    supplierVariantId: `${supplierKey}_${gtin}_${n}`,
    updatedAt: "2026-12-01T10:00:00.000Z",
    price: "100.00",
    stock: 3,
    manualPrice: "149.00",
    manualStock: null,
    manualLock: true,
    manualNote: null,
    deliveryType: null,
    supplierProductName: "adidas Samba OG",
    supplierBrand: "adidas",
    supplierSku: "SKU",
    supplierProductType: null,
    sizeRaw: "42",
    hostedImageUrl: "https://img.example/x.jpg",
    sourceImageUrl: "https://img.example/x.jpg",
    imageSyncStatus: null,
    images: null,
    sizeEu: "42",
    sizeUs: "8.5",
    productUrlKey: "adidas-samba-og",
    productName: "adidas Samba OG",
    productBrand: "adidas",
    productRetailPrice: "120",
    partnerKeys: ["ner"],
    ...over,
  };
}

describe("catalogPricesFromRows: the price the price file publishes for the elected offer", () => {
  it("a locked offer publishes its manual price as it is, keyed by the barcode key", () => {
    const prices = catalogPricesFromRows([row()], NO_SCOPE);
    expect(prices.get(GTIN)).toBe(149);
    expect(prices.size).toBe(1);
  });

  it("the in-stock offer is elected over a cheaper sold-out one (the feed's rule)", () => {
    const inStock = row({ manualPrice: "149.00", manualStock: 2, supplierKey: "ner" });
    const soldOutCheaper = row({ manualPrice: "120.00", manualStock: 0, supplierKey: "ner" });
    expect(catalogPricesFromRows([soldOutCheaper, inStock], NO_SCOPE).get(GTIN)).toBe(149);
    expect(catalogPricesFromRows([inStock, soldOutCheaper], NO_SCOPE).get(GTIN)).toBe(149);
  });

  it("a barcode whose offers are all sold out still has its price (the price file still prints a row)", () => {
    expect(catalogPricesFromRows([row({ manualStock: 0 })], NO_SCOPE).get(GTIN)).toBe(149);
  });

  it("every spelling of a barcode elects together, and the answer is keyed on the digits without leading zeros", () => {
    const upc = row({ gtin: "196149312345", manualPrice: "180.00", manualStock: 1 });
    const ean = row({ gtin: "0196149312345", manualPrice: "170.00", manualStock: 1 });
    const prices = catalogPricesFromRows([upc, ean], NO_SCOPE);
    // One winner for the one barcode, under its stripped key; never two offers.
    expect([...prices.keys()]).toEqual(["196149312345"]);
    expect([170, 180]).toContain(prices.get("196149312345"));
  });

  it("respects the feed's supplier scope: a blocked supplier gives no price, an allow list keeps only its suppliers", () => {
    expect(catalogPricesFromRows([row({ supplierKey: "ner" })], { allowlist: "", blocklist: "ner" }).size).toBe(0);
    expect(catalogPricesFromRows([row({ supplierKey: "ner" })], { allowlist: "stx,the", blocklist: "" }).size).toBe(0);
    expect(catalogPricesFromRows([row({ supplierKey: "ner" })], { allowlist: "ner", blocklist: "" }).get(GTIN)).toBe(149);
    // Only the blocked supplier's offer is dropped: the other one still sets the price.
    const prices = catalogPricesFromRows([row({ supplierKey: "ner", manualPrice: "149.00" }), row({ supplierKey: "stx", manualPrice: "199.00", manualStock: 1 })], { allowlist: "", blocklist: "ner" });
    expect(prices.get(GTIN)).toBe(199);
  });

  it("an offer without an image, without a usable price, or from a permanently blocked supplier is not in the feed: no price", () => {
    expect(catalogPricesFromRows([row({ hostedImageUrl: null, sourceImageUrl: null, images: null })], NO_SCOPE).size).toBe(0);
    expect(catalogPricesFromRows([row({ price: "0", manualPrice: null, manualLock: false })], NO_SCOPE).size).toBe(0);
    expect(catalogPricesFromRows([row({ supplierKey: "trm" })], NO_SCOPE).size).toBe(0);
  });

  it("an invalid barcode, an empty answer, no rows: nothing, never a zero", () => {
    expect(catalogPricesFromRows([], NO_SCOPE).size).toBe(0);
    expect(catalogPricesFromRows([row({ gtin: "12" })], NO_SCOPE).size).toBe(0);
    expect(catalogPricesFromRows([row({ gtin: null })], NO_SCOPE).size).toBe(0);
  });
});

describe("loadCatalogPrices: one indexed read per batch of barcodes", () => {
  const reader = (rows: CatalogMappingRow[] | (() => never)) =>
    vi.fn(async (_sql: string, params: unknown[] = []) => {
      if (typeof rows === "function") return rows();
      const forms = params[0] as string[];
      return rows.filter((r) => forms.includes(String(r.gtin)));
    }) as unknown as Query & ReturnType<typeof vi.fn>;

  it("asks for the barcodes under every spelling, with the feed's mapping statuses, in ONE read", async () => {
    const q = reader([row()]);
    const prices = await loadCatalogPrices(q, [GTIN, "04067892061461", GTIN, null, undefined, ""]);
    expect(q).toHaveBeenCalledTimes(1);
    const [sql, params] = (q as any).mock.calls[0] as [string, unknown[]];
    // Indexed lookup on VariantMapping.gtin, never a scan; the join is on the unique supplierVariantId.
    expect(sql).toMatch(/"VariantMapping" m\s+JOIN "SupplierVariant" v ON v\."supplierVariantId" = m\."supplierVariantId"/);
    expect(sql).toMatch(/m\."gtin" = ANY\(\$1::text\[\]\)/);
    expect(sql).toMatch(/m\."status" = ANY\(\$2::text\[\]\)/);
    expect(params[1]).toEqual([...FEED_ELIGIBLE_MAPPING_STATUSES]);
    expect(params[0]).toEqual(expect.arrayContaining([GTIN, `0${GTIN}`]));
    // The same barcode in two spellings counts once.
    expect((params[0] as string[]).length).toBe(new Set(params[0] as string[]).size);
    expect(prices.get(GTIN)).toBe(149);
  });

  it("many barcodes are read in batches, never one query per barcode", async () => {
    const gtins = Array.from({ length: 1000 }, (_, i) => `4067892${String(100000 + i)}`);
    const q = reader([]);
    await loadCatalogPrices(q, gtins);
    // 400 barcodes per read: 3 reads for 1000 barcodes.
    expect(q).toHaveBeenCalledTimes(3);
  });

  it("nothing to ask: no read at all", async () => {
    const q = reader([]);
    expect((await loadCatalogPrices(q, [])).size).toBe(0);
    expect((await loadCatalogPrices(q, [null, undefined, "", "abc"])).size).toBe(0);
    expect(q).not.toHaveBeenCalled();
  });

  it("a failing read rejects: « unreadable » is never answered as « no price »", async () => {
    const q = reader(() => {
      throw new Error("connection lost");
    });
    await expect(loadCatalogPrices(q, [GTIN])).rejects.toThrow("connection lost");
  });
});
