import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shopify/restock/scanRestockOrchestrator", () => ({ resolveGtinFromLocalSources: vi.fn() }));
vi.mock("@/shopify/restock/shopifyRestockInventory", () => ({ findShopifyVariantByGtin: vi.fn() }));
vi.mock("@/galaxus/kickdb/client", async () => {
  const real = await vi.importActual<any>("@/galaxus/kickdb/client").catch(() => ({}));
  return { ...real, searchStockxProducts: vi.fn(), searchUnifiedGtins: vi.fn(async () => { throw new Error("Missing KICKDB_API_KEY"); }) };
});

import { cachedLookupGtinOnline, clearGtinLookupCache, lookupGtinOnline } from "./warehouseGtinLookup";

const GTIN = "196152183019";
const noLocal = async () => null;
const noBarcodes = async () => null;
const noShop = async () => ({ match: null, ambiguous: false, rawMatches: [] });
const noKick = async () => ({ data: [] });
const noPage = () => null;

const kickProduct = (variants: any[]) => ({
  title: "Air Jordan 1 Retro High OG Chicago",
  sku: "DZ5485-612",
  slug: "air-jordan-1-retro-high-og-chicago",
  brand: "Jordan",
  variants,
});

beforeEach(() => {
  clearGtinLookupCache();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

const ggHit = {
  error: false,
  product: { product_name: "Air Jordan 1 Retro High OG", product_brand: "Jordan", product_style_code: "DZ5485-612", product_colorway: "Chicago", product_image: "https://barcodes.gg/api/image/uid/x" },
  barcode: { barcode_type: "GTIN12", barcode_value: GTIN, product_size: { us: "9", uk: "8", eu: "42.5" } },
};

describe("lookupGtinOnline", () => {
  it("Barcodes.gg answers model, colourway and the size of this exact code in one call, after the shop and KickDB miss", async () => {
    const kick = vi.fn(noKick);
    const found = await lookupGtinOnline(GTIN, { localSources: noLocal, shopifyByGtin: noShop as any, barcodesGg: async () => ggHit, kickdbSearch: kick as any });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "ONLINE", brand: "Jordan", name: "Air Jordan 1 Retro High OG", styleCode: "DZ5485-612", colorway: "Chicago", sizeUs: "9", sizeEu: "42.5", sizeLabel: "US 9", gtin: GTIN });
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("asks KickDB by barcode first and keeps a non-shoe size", async () => {
    const gg = vi.fn(async () => ggHit);
    const found = await lookupGtinOnline(GTIN, {
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      barcodesGg: gg,
      kickdbByGtin: async () => [{ brand: "Send", name: "Tasse", sku: "SEND-CUP", size: "One Size", image: "https://img/cup.jpg", variant_id: "v1", identifier: GTIN, source: "stockx" }],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "KICKDB", brand: "Send", name: "Tasse", styleCode: "SEND-CUP", sizeLabel: "One Size", gtin: GTIN });
    expect(gg).not.toHaveBeenCalled();
  });

  it("does not spend a Barcodes.gg request when KickDB already knows the code", async () => {
    const gg = vi.fn(async () => ggHit);
    const found = await lookupGtinOnline(GTIN, {
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      barcodesGg: gg,
      kickdbSearch: (async () => ({ data: [kickProduct([{ size_us: "9", size_eu: "42.5", gtin: GTIN }])] })) as any,
    });
    expect(found[0]).toMatchObject({ source: "KICKDB" });
    expect(gg).not.toHaveBeenCalled();
  });

  it("W-51: a KickDB hit carries the other GTINs of the same size (gtin, ean, identifiers) as altGtins, never the scanned one", async () => {
    const found = await lookupGtinOnline(GTIN, {
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      barcodesGg: noBarcodes,
      kickdbSearch: (async () => ({
        data: [
          kickProduct([
            { size_us: "9", size_eu: "42.5", gtin: GTIN, ean: "4067904972747", identifiers: [{ identifier: GTIN }, { identifier: "4067904972747" }, { identifier: "00196152183019" }, { identifier: "5012345678900" }] },
            { size_us: "10", size_eu: "44", gtin: "196152183026" },
          ]),
        ],
      })) as any,
    });
    expect(found).toHaveLength(1);
    expect(found[0].altGtins?.sort()).toEqual(["4067904972747", "5012345678900"]) // the zero-padded form of the scanned code is the scanned code;
  });

  it("ignores a Barcodes.gg record without size, and a code they do not hold", async () => {
    const shop = vi.fn(noShop);
    const noSize = { ...ggHit, barcode: { ...ggHit.barcode, product_size: { us: null, uk: null, eu: null } } };
    await lookupGtinOnline(GTIN, { localSources: noLocal, barcodesGg: async () => noSize, shopifyByGtin: shop as any, kickdbSearch: noKick as any, brandPage: noPage });
    expect(shop).toHaveBeenCalledTimes(1);
    expect(await lookupGtinOnline(GTIN, { localSources: noLocal, barcodesGg: noBarcodes, shopifyByGtin: noShop as any, kickdbSearch: noKick as any, brandPage: noPage })).toEqual([]);
  });

  it("answers from the wider local tables first, without any network call", async () => {
    const kick = vi.fn(noKick);
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: async () => ({ slug: null, styleSku: "HQ2157-110", title: "Samba OG", brand: "adidas", image: null, sizeEu: "42", sizeUs: null, source: "supplier-variant-stx" }),
      kickdbSearch: kick as any,
    });
    expect(found).toHaveLength(1);
    // Supplier labels are kept as written: no blind conversion.
    expect(found[0]).toMatchObject({ source: "SUPPLIER_VARIANT", name: "Samba OG", sizeLabel: "42", sizeEu: null, gtin: GTIN });
    expect(kick).not.toHaveBeenCalled();
  });

  it("never offers a model without its size", async () => {
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: async () => ({ slug: null, styleSku: "X", title: "Samba OG", brand: null, image: null, sizeEu: null, sizeUs: null, source: "partner-variant" }),
      shopifyByGtin: noShop as any,
      kickdbSearch: noKick as any,
      brandPage: noPage,
    });
    expect(found).toEqual([]);
  });

  it("finds the shop variant carrying the barcode, size from its EU title", async () => {
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: noLocal,
      shopifyByGtin: (async () => ({ match: { productId: "gid://shopify/Product/1", productTitle: "Jordan 1 Chicago", variantTitle: "42.5", sku: "DZ5485-612" }, ambiguous: false, rawMatches: [] })) as any,
      shopImage: async () => "https://cdn.shopify.com/jordan.jpg",
    });
    expect(found[0]).toMatchObject({ source: "ONLINE", name: "Jordan 1 Chicago", sizeLabel: "EU 42.5", sizeEu: "42.5", imageUrl: "https://cdn.shopify.com/jordan.jpg" });
  });

  it("keeps the shop identification when the picture cannot be fetched", async () => {
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: noLocal,
      shopifyByGtin: (async () => ({ match: { productId: "gid://shopify/Product/1", productTitle: "Jordan 1 Chicago", variantTitle: "42.5", sku: "DZ5485-612" }, ambiguous: false, rawMatches: [] })) as any,
      shopImage: async () => {
        throw new Error("Shopify 429");
      },
    });
    expect(found[0]).toMatchObject({ name: "Jordan 1 Chicago", imageUrl: null });
  });

  it("goes Google → style code → KickDB and keeps only the size whose barcode is the scanned one", async () => {
    const search = vi.fn(async (q: string) =>
      q === "DZ5485-612"
        ? { data: [kickProduct([{ size_us: "9", size_eu: "42.5", gtin: GTIN }, { size_us: "10", size_eu: "44", gtin: "196152183026" }])] }
        : { data: [] }
    );
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      kickdbSearch: search as any,
      brandPage: async () => ({ ok: true, brand: "nike", styleCode: "DZ5485-612", url: "https://www.nike.com/ch/t/x/DZ5485-612", evidence: [] }),
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "KICKDB", styleCode: "DZ5485-612", sizeUs: "9", sizeEu: "42.5", sizeLabel: "US 9", gtin: GTIN });
  });

  it("keeps a Google page that contains the barcode when the hit is not a shoe", async () => {
    const found = await lookupGtinOnline(GTIN, {
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      barcodesGg: noBarcodes,
      kickdbSearch: noKick as any,
      kickdbByGtin: async () => [],
      brandPage: async () => ({
        ok: false,
        brand: "nike",
        styleCode: null,
        url: null,
        evidence: [],
        error: "style_code_not_found",
        results: [
          {
            link: "https://shop.example/socks",
            title: "Nike Everyday Elevated IH8522-902",
            snippet: `38-42 ${GTIN}`,
          },
        ],
      }),
    });
    expect(found[0]).toMatchObject({ source: "ONLINE", brand: "Nike", styleCode: "IH8522-902", sizeLabel: "38-42", gtin: GTIN });
  });

  it("falls back to Google search results when Nike product page returns 404", async () => {
    const found = await lookupGtinOnline("198729005700", {
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      barcodesGg: noBarcodes,
      kickdbSearch: noKick as any,
      kickdbByGtin: async () => [],
      brandPage: async () => ({
        ok: true,
        brand: "nike",
        styleCode: "IH8522-902",
        url: "https://www.nike.com/ch/t/x/IH8522-902",
        evidence: [],
        results: [
          {
            link: "https://www.ebay.co.uk/itm/800973692855",
            title: "Nike Everyday Elevated Socks 38-42 198729005700",
            snippet: "Nike Everyday Elevated Socks 3 Pairs Black IH8522 902. UPC. 198729005700.",
          },
        ],
      }),
      nikePage: async () => {
        throw new Error("Nike HTTP 404");
      },
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "ONLINE", brand: "Nike", styleCode: "IH8522-902", sizeLabel: "38-42", gtin: "198729005700" });
  });

  it("falls back to the Nike page (one GTIN per size) when KickDB has no such size", async () => {
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: noLocal,
      shopifyByGtin: noShop as any,
      kickdbSearch: noKick as any,
      brandPage: async () => ({ ok: true, brand: "nike", styleCode: "BQ5453-001", url: "https://www.nike.com/ch/t/x/BQ5453-001", evidence: [] }),
      nikePage: (async () => ({
        brand: "Nike",
        name: "Nike Revolution 7",
        sku: "BQ5453-001",
        color: "Black",
        images: ["https://static.nike.com/a.png"],
        sizes: [
          { nikeLabel: "2C", euSize: "17", gtin: "196152183002" },
          { nikeLabel: "3C", euSize: "18.5", gtin: GTIN },
        ],
      })) as any,
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "ONLINE", name: "Nike Revolution 7", sizeLabel: "EU 18.5", colorway: "Black" });
  });

  it("a failing tier never blocks the next one", async () => {
    const found = await lookupGtinOnline(GTIN, {
      barcodesGg: noBarcodes,
      localSources: async () => {
        throw new Error("db down");
      },
      shopifyByGtin: (async () => {
        throw new Error("Shopify 429");
      }) as any,
      kickdbSearch: (async () => ({ data: [kickProduct([{ size_us: "9", size_eu: "42.5", gtin: GTIN }])] })) as any,
    });
    expect(found[0]).toMatchObject({ source: "KICKDB", sizeEu: "42.5" });
  });

  it("throws when no online source could answer (keys missing), but returns [] once one searched and found nothing", async () => {
    const dead = (async () => {
      throw new Error("Missing KICKDB_API_KEY");
    }) as any;
    await expect(lookupGtinOnline(GTIN, { localSources: noLocal, barcodesGg: dead, shopifyByGtin: dead, kickdbSearch: dead, brandPage: noPage })).rejects.toThrow();
    await expect(lookupGtinOnline(GTIN, { localSources: noLocal, barcodesGg: dead, shopifyByGtin: noShop as any, kickdbSearch: dead, brandPage: noPage })).resolves.toEqual([]);
  });
});

describe("cachedLookupGtinOnline", () => {
  it("shares one lookup between concurrent scans of the same code and caches the answer", async () => {
    const { resolveGtinFromLocalSources } = await import("@/shopify/restock/scanRestockOrchestrator");
    const { findShopifyVariantByGtin } = await import("@/shopify/restock/shopifyRestockInventory");
    vi.mocked(resolveGtinFromLocalSources).mockResolvedValue({ slug: null, styleSku: "S1", title: "Dunk Low", brand: "Nike", image: null, sizeEu: "41", sizeUs: null, source: "supplier-variant-stx" });
    const [a, b] = await Promise.all([cachedLookupGtinOnline(GTIN), cachedLookupGtinOnline(GTIN)]);
    await cachedLookupGtinOnline(GTIN);
    expect(a).toEqual(b);
    expect(a[0].name).toBe("Dunk Low");
    expect(resolveGtinFromLocalSources).toHaveBeenCalledTimes(1);
    expect(findShopifyVariantByGtin).not.toHaveBeenCalled();
  });
});
