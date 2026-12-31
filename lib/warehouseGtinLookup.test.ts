import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shopify/restock/scanRestockOrchestrator", () => ({ resolveGtinFromLocalSources: vi.fn() }));
vi.mock("@/shopify/restock/shopifyRestockInventory", () => ({ findShopifyVariantByGtin: vi.fn() }));
vi.mock("@/lib/warehouseGtinEverywhere", () => ({ ownDataByGtin: vi.fn(async () => []), ownDataByText: vi.fn(async () => []) }));
vi.mock("@/galaxus/kickdb/client", async () => {
  const real = await vi.importActual<any>("@/galaxus/kickdb/client").catch(() => ({}));
  return { ...real, searchStockxProducts: vi.fn(), searchUnifiedGtins: vi.fn(async () => { throw new Error("Missing KICKDB_API_KEY"); }) };
});

import { cachedLookupGtinOnline, clearGtinLookupCache, lookupGtinOnline, needsSize, styleFromShopSku } from "./warehouseGtinLookup";

const GTIN = "196152183019";
const noLocal = async () => null;
const noBarcodes = async () => null;
const noFood = async () => null;
const noShop = async () => ({ match: null, ambiguous: false, rawMatches: [] });
const noKick = async () => ({ data: [] });
const noKickGtin = async () => [];
const noPage = () => null;
/** Shared stubs so a test that targets one tier does not hit Open Food Facts / SerpAPI for real. */
const missOnline = {
  localSources: noLocal,
  openFoodFacts: noFood,
  shopifyByGtin: noShop as any,
  barcodesGg: noBarcodes,
  kickdbByGtin: noKickGtin,
  kickdbSearch: noKick as any,
  brandPage: noPage,
  pcktByBarcode: async () => [],
  stxSource: () => "kickdb" as const,
  storeSize: async () => null,
  ownData: async () => [],
  shopHtml: async () => null,
  styleWeb: async () => [],
};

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
  it("Barcodes.gg answers model, colourway and the size of this exact code after KickDB / food / shop / Google miss", async () => {
    const gg = vi.fn(async () => ggHit);
    const found = await lookupGtinOnline(GTIN, { ...missOnline, barcodesGg: gg });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "ONLINE", brand: "Jordan", name: "Air Jordan 1 Retro High OG", styleCode: "DZ5485-612", colorway: "Chicago", sizeUs: "9", sizeEu: "42.5", sizeLabel: "EU 42.5", gtin: GTIN });
    expect(gg).toHaveBeenCalledTimes(1);
  });

  it("with pckt, the scanned barcode's own StockX sizes win: Foam Runner 195746242132 is EU 42 (UK 8), never a conversion", async () => {
    const legacy = vi.fn(noKickGtin);
    const found = await lookupGtinOnline("195746242132", {
      ...missOnline,
      stxSource: () => "pckt",
      kickdbByGtin: legacy,
      pcktByBarcode: async () =>
        [
          {
            title: "adidas Yeezy Foam RNR Stone Salt",
            brand: "adidas",
            sku: "GV6840",
            variants: [
              {
                id: "v7",
                size: "7",
                size_type: "us m",
                sizes: [{ size: "US M 7", type: "us m" }, { size: "UK 7", type: "uk" }, { size: "EU 40.5", type: "eu" }],
                identifiers: [{ identifier: "195746240862", identifier_type: "UPC" }],
              },
              {
                id: "v8",
                size: "8",
                size_type: "us m",
                sizes: [{ size: "US M 8", type: "us m" }, { size: "UK 8", type: "uk" }, { size: "EU 42", type: "eu" }],
                identifiers: [
                  { identifier: "195746242132", identifier_type: "UPC" },
                  { identifier: "4066746976197", identifier_type: "EAN-13" },
                ],
              },
            ],
          },
        ] as any,
    });
    expect(legacy).not.toHaveBeenCalled();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "KICKDB", name: "adidas Yeezy Foam RNR Stone Salt", sizeEu: "42", sizeLabel: "EU 42", gtin: "195746242132" });
    expect(found[0].altGtins).toContain("4066746976197");
  });

  it("asks KickDB by barcode first and keeps a non-shoe size", async () => {
    const gg = vi.fn(async () => ggHit);
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      barcodesGg: gg,
      kickdbByGtin: async () => [{ brand: "Send", name: "Tasse", sku: "SEND-CUP", size: "One Size", image: "https://img/cup.jpg", variant_id: "v1", identifier: GTIN, source: "stockx" }],
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "KICKDB", brand: "Send", name: "Tasse", styleCode: "SEND-CUP", sizeLabel: "One Size", gtin: GTIN });
    expect(gg).not.toHaveBeenCalled();
  });

  it("Open Food Facts identifies a drink with a durable front photo (no SerpAPI)", async () => {
    const brandPage = vi.fn(noPage);
    const found = await lookupGtinOnline("7340131603842", {
      ...missOnline,
      brandPage,
      openFoodFacts: async () => ({
        product_name: "NOCCO Ramonade",
        brands: "NOCCO",
        quantity: "330 ml",
        image_front_url: "https://images.openfoodfacts.org/images/products/734/013/160/3842/front_de.3.400.jpg",
      }),
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      source: "ONLINE",
      brand: "NOCCO",
      name: "NOCCO Ramonade 330 ml",
      sizeLabel: "330 ml",
      imageUrl: "https://images.openfoodfacts.org/images/products/734/013/160/3842/front_de.3.400.jpg",
      gtin: "7340131603842",
    });
    expect(brandPage).not.toHaveBeenCalled();
  });

  it("does not spend a Barcodes.gg request when KickDB already knows the code", async () => {
    const gg = vi.fn(async () => ggHit);
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      barcodesGg: gg,
      kickdbByGtin: async () => [{ brand: "Jordan", name: "Air Jordan 1", sku: "DZ5485-612", size: "US 9", identifier: GTIN, source: "stockx" }],
    });
    expect(found[0]).toMatchObject({ source: "KICKDB" });
    expect(gg).not.toHaveBeenCalled();
  });

  it("W-51: a KickDB hit carries the other GTINs of the same size (gtin, ean, identifiers) as altGtins, never the scanned one", async () => {
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      brandPage: async () => ({ ok: true, brand: "nike", styleCode: "DZ5485-612", url: null, evidence: [] }),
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
    expect(found[0].altGtins?.sort()).toEqual(["4067904972747", "5012345678900"]); // the zero-padded form of the scanned code is the scanned code
  });

  it("a Barcodes.gg hit without shoe size still names the article; empty catalogue returns []", async () => {
    const shop = vi.fn(noShop);
    const noSize = { ...ggHit, barcode: { ...ggHit.barcode, product_size: { us: null, uk: null, eu: null } } };
    const withName = await lookupGtinOnline(GTIN, { ...missOnline, barcodesGg: async () => noSize, shopifyByGtin: shop as any });
    expect(shop).toHaveBeenCalledTimes(1);
    expect(withName[0]).toMatchObject({ name: "Air Jordan 1 Retro High OG", brand: "Jordan" });
    expect(await lookupGtinOnline(GTIN, { ...missOnline })).toEqual([]);
  });

  it("answers from the wider local tables first, without any network call", async () => {
    const kick = vi.fn(noKick);
    const food = vi.fn(noFood);
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      openFoodFacts: food,
      localSources: async () => ({ slug: null, styleSku: "HQ2157-110", title: "Samba OG", brand: "adidas", image: null, sizeEu: "42", sizeUs: null, source: "supplier-variant-stx" }),
      kickdbSearch: kick as any,
    });
    expect(found).toHaveLength(1);
    // Supplier labels are kept as written: no blind conversion.
    expect(found[0]).toMatchObject({ source: "SUPPLIER_VARIANT", name: "Samba OG", sizeLabel: "42", sizeEu: null, gtin: GTIN });
    expect(kick).not.toHaveBeenCalled();
    expect(food).not.toHaveBeenCalled();
  });

  it("never offers a model without its size", async () => {
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      localSources: async () => ({ slug: null, styleSku: "X", title: "Samba OG", brand: null, image: null, sizeEu: null, sizeUs: null, source: "partner-variant" }),
    });
    expect(found).toEqual([]);
  });

  it("finds the shop variant carrying the barcode, size from its EU title", async () => {
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      shopifyByGtin: (async () => ({ match: { productId: "gid://shopify/Product/1", productTitle: "Jordan 1 Chicago", variantTitle: "42.5", sku: "DZ5485-612" }, ambiguous: false, rawMatches: [] })) as any,
      shopImage: async () => "https://cdn.shopify.com/jordan.jpg",
    });
    expect(found[0]).toMatchObject({ source: "ONLINE", name: "Jordan 1 Chicago", sizeLabel: "EU 42.5", sizeEu: "42.5", imageUrl: "https://cdn.shopify.com/jordan.jpg" });
  });

  it("keeps the shop identification when the picture cannot be fetched", async () => {
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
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
      ...missOnline,
      kickdbSearch: search as any,
      brandPage: async () => ({ ok: true, brand: "nike", styleCode: "DZ5485-612", url: "https://www.nike.com/ch/t/x/DZ5485-612", evidence: [] }),
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "KICKDB", styleCode: "DZ5485-612", sizeUs: "9", sizeEu: "42.5", sizeLabel: "EU 42.5", gtin: GTIN });
  });

  it("when Google names the style but KickDB has no barcode match, offers every size of that style", async () => {
    const found = await lookupGtinOnline("197615660566", {
      ...missOnline,
      brandPage: async () => ({ ok: true, brand: "adidas", styleCode: "JI0188", url: null, evidence: [] }),
      kickdbSearch: (async () => ({
        data: [
          {
            title: "adidas SL 72 OG Dark Brown White (Women's)",
            sku: "JI0188",
            brand: "adidas",
            variants: [
              { size_us: "7W", size_eu: "38", id: "a" },
              { size_us: "8W", size_eu: "39", id: "b" },
              { size_us: "9W", size_eu: "40", id: "c" },
            ],
          },
        ],
      })) as any,
    });
    expect(found.length).toBe(3);
    expect(found.every((c) => c.gtin === "197615660566" && c.styleCode === "JI0188")).toBe(true);
    expect(found.map((c) => c.sizeUs).sort()).toEqual(["7W", "8W", "9W"]);
  });

  it("keeps a Google page that contains the barcode when the hit is not a shoe", async () => {
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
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
      ...missOnline,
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
      ...missOnline,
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
      ...missOnline,
      localSources: async () => {
        throw new Error("db down");
      },
      shopifyByGtin: (async () => {
        throw new Error("Shopify 429");
      }) as any,
      kickdbByGtin: async () => [{ brand: "Jordan", name: "AJ1", sku: "X", size: "EU 42.5", identifier: GTIN, source: "stockx" }],
    });
    expect(found[0]).toMatchObject({ source: "KICKDB", sizeEu: "42.5" });
  });

  it("throws when no online source could answer (keys missing), but returns [] once one searched and found nothing", async () => {
    const dead = (async () => {
      throw new Error("Missing KICKDB_API_KEY");
    }) as any;
    await expect(
      lookupGtinOnline(GTIN, {
        localSources: noLocal,
        openFoodFacts: dead,
        barcodesGg: dead,
        shopifyByGtin: dead,
        kickdbByGtin: dead,
        kickdbSearch: dead,
        brandPage: noPage,
      })
    ).rejects.toThrow();
    await expect(
      lookupGtinOnline(GTIN, {
        localSources: noLocal,
        openFoodFacts: noFood,
        barcodesGg: dead,
        shopifyByGtin: noShop as any,
        kickdbByGtin: noKickGtin,
        kickdbSearch: dead,
        brandPage: noPage,
      })
    ).resolves.toEqual([]);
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

describe("a shoe named by its barcode never stays without size (12-15 reception: 6 pairs stored « Unique »)", () => {
  const NB = "198687901144";
  const nbPage = (gtin: string) => async () => ({
    ok: false, brand: "new balance", styleCode: null, url: null, evidence: [], error: "style_code_not_found",
    results: [{ link: "https://newayciampino.it/products/unisex-new-balance-1906-white-red-donna-g19065ak-649660?srsltid=x", title: "New Balance 1906 White Red Donna", snippet: `... ${gtin}","requires_selling_plan":false` }],
  });

  it("reads the size of this barcode from the shop's own product data (New Balance 1906 → EU 37.5)", async () => {
    const storeSize = vi.fn(async () => ({ sizeLabel: "EU 37.5", sizeEu: "37.5", sizeUs: null, url: "x" }));
    const found = await lookupGtinOnline(NB, { ...missOnline, brandPage: nbPage(NB), storeSize });
    expect(found[0]).toMatchObject({ name: "New Balance 1906 White Red Donna", sizeLabel: "EU 37.5", sizeEu: "37.5" });
  });

  it("a sizeless shoe asks Barcodes.gg next and takes its size (Novablast 4571633471902 → EU 43.5)", async () => {
    const barcodesGg = vi.fn(async () => ({
      product: { product_name: "ASICS Novablast 5 Sunny Sizzle", product_brand: "ASICS" },
      barcode: { product_size: { us: "9.5", uk: "8.5", eu: "43.5" } },
    }));
    const found = await lookupGtinOnline("4571633471902", {
      ...missOnline,
      barcodesGg,
      brandPage: async () => ({ ok: false, brand: "asics", styleCode: null, url: null, evidence: [], results: [{ link: "https://www.decathlon.it/p/x", title: "Scarpe Running Asics Novablast 5 Adulto", snippet: "Codice EAN: 4571633471902" }] }),
    });
    expect(barcodesGg).toHaveBeenCalled();
    expect(found[0]).toMatchObject({ sizeEu: "43.5" });
  });

  it("when no source knows the size, the shoe comes back with no size (the operator types it), never « Unique »", async () => {
    const found = await lookupGtinOnline(NB, { ...missOnline, brandPage: nbPage(NB) });
    expect(found[0]).toMatchObject({ name: "New Balance 1906 White Red Donna", sizeLabel: null, sizeEu: null });
  });
});

describe("socks and garments have sizes too (31.12: Alo Throwback Sock M stored « Unique »)", () => {
  const SOCK = "191677279704";
  const brandPage = async () => ({
    ok: false, brand: "alo", styleCode: null, url: null, evidence: [], error: "style_code_not_found",
    results: [{ link: "https://www.amazon.com/dp/x", title: "Alo Unisex Throwback Sock - Black/White", snippet: `UPC ${SOCK}` }],
  });

  it("comes back with no size when no source knows it, so the operator types S or M", async () => {
    const found = await lookupGtinOnline(SOCK, { ...missOnline, brandPage: brandPage as any });
    expect(found[0].name).toContain("Throwback Sock");
    expect(found[0].sizeLabel).toBeNull();
  });

  it("asks for a size on socks and garments, not on toys, bags or caps", () => {
    for (const n of ["Alo Unisex Throwback Sock - Black/White", "Alo Accolade 1/4 Zip Pullover Black", "Alo Airlift Legging"]) expect(needsSize(n, "Alo")).toBe(true);
    for (const n of ["LEGO Star Wars Tank", "Pokémon Booster Display", "Sprayground Shark Backpack", "Alo Off-Duty Cap"]) expect(needsSize(n, null)).toBe(false);
  });
});

describe("styleFromShopSku", () => {
  it("keeps the brand code, drops the size and internal ids", () => {
    expect(styleFromShopSku("1168717-SPHL-38")).toBe("1168717-SPHL");
    expect(styleFromShopSku("KJ3431-40 2/3")).toBe("KJ3431");
    expect(styleFromShopSku("DD1503-801-38.5")).toBe("DD1503-801");
    expect(styleFromShopSku("DD1503-801")).toBe("DD1503-801");
    expect(styleFromShopSku("24c5d47d-9ca7-477d-8aba-b7de142bb364-36")).toBeNull();
    expect(styleFromShopSku(null)).toBeNull();
  });
});


describe("searches everywhere (22.12: a scan must not give up before the screen gets the answer)", () => {
  const ownShoe = {
    source: "ONLINE" as const,
    origin: "Commande Galaxus",
    gtin: GTIN,
    brand: null,
    name: "Nike Total 90",
    styleCode: null,
    colorway: null,
    sizeSystem: "EU",
    sizeLabel: "EU 48.5",
    sizeEu: "48.5",
    sizeUs: null,
    imageUrl: null,
    kickdbVariantId: null,
    supplierVariantId: null,
  };

  it("a barcode in one of our own tables (a Galaxus order) answers before any network source is asked", async () => {
    const kick = vi.fn(noKickGtin);
    const shop = vi.fn(noShop);
    const found = await lookupGtinOnline(GTIN, { ...missOnline, ownData: async () => [ownShoe], kickdbByGtin: kick, shopifyByGtin: shop as any });
    expect(found[0]).toMatchObject({ name: "Nike Total 90", sizeEu: "48.5", origin: "Commande Galaxus" });
    expect(kick).not.toHaveBeenCalled();
    expect(shop).not.toHaveBeenCalled();
  });

  it("the deadline returns what was found by then (a sizeless shoe), never an error, when a source hangs", async () => {
    const sizeless = { ...ownShoe, name: "Air Jordan 1 Retro High OG", sizeSystem: null, sizeLabel: null, sizeEu: null };
    const t0 = Date.now();
    const found = await lookupGtinOnline(
      GTIN,
      { ...missOnline, ownData: async () => [sizeless], kickdbByGtin: () => new Promise(() => undefined) },
      { deadlineMs: 150 }
    );
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(found[0]).toMatchObject({ name: "Air Jordan 1 Retro High OG", sizeLabel: null });
  });

  it("Google and Barcodes.gg run together: a slow Google costs no extra wait once Barcodes.gg knows the size", async () => {
    let googleStarted = 0;
    let barcodesStarted = 0;
    const found = await lookupGtinOnline(GTIN, {
      ...missOnline,
      brandPage: () => {
        googleStarted = Date.now();
        return new Promise((resolve) => setTimeout(() => resolve({ ok: false, brand: null, styleCode: null, url: null, evidence: [], results: [] } as any), 80));
      },
      barcodesGg: async () => {
        barcodesStarted = Date.now();
        return { product: { product_name: "Air Jordan 1 Retro High OG", product_brand: "Jordan" }, barcode: { product_size: { eu: "42", us: "8.5" } } };
      },
    });
    expect(barcodesStarted - googleStarted).toBeLessThan(40);
    expect(found[0]).toMatchObject({ name: "Air Jordan 1 Retro High OG", sizeEu: "42", origin: "Barcodes.gg" });
  });

  it("opens the shop page Google named and keeps size, photo and a clean title (Nike Park III shorts)", async () => {
    const html = `<script type="application/ld+json">[{"@type":"ProductGroup","name":"Šortky Nike Dri-FIT Park III","productID":"hv8291-100","brand":{"name":"Nike"},"color":"white","image":["https://img.example/park.png"],"hasVariant":[{"@type":"Product","gtin":"198488483238","offers":{"url":"https://shop.example/p?size=m"}}]}]</script>`;
    const found = await lookupGtinOnline("198488483238", {
      ...missOnline,
      brandPage: async () => ({
        ok: false,
        brand: "nike",
        styleCode: "HV8291-100",
        url: null,
        evidence: [],
        results: [{ link: "https://www.sportli.sk/tovar/x", title: "Šortky Nike Dri-FIT Park III hv8291-100 Veľkosť M", snippet: "EAN: 198488483238" }],
      }) as any,
      styleWeb: async () => [{ link: "https://11teamsports.ie/p/nike-park-iii-short-hv8291-100", title: "Shorts Nike Dri-FIT Park III" }],
      shopHtml: async (url) => (url.includes("11teamsports") ? html : null),
    });
    expect(found[0]).toMatchObject({
      source: "ONLINE",
      origin: "Boutique en ligne",
      name: "Nike Dri-FIT Park III White",
      styleCode: "HV8291-100",
      sizeLabel: "M",
      imageUrl: "https://img.example/park.png",
      gtin: "198488483238",
    });
  });
});
