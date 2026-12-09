import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn(),
    supplierVariant: {
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock("@/lib/shopifyAdmin", () => ({
  shopifyGraphQL: vi.fn(),
}));

vi.mock("@/shopify/inventory/physicalAvailability", () => ({
  loadPhysicalMirrorStockByGtin: vi.fn(),
}));

vi.mock("@/shopify/restock/shopifyRestockInventory", () => ({
  findShopifyVariantByGtin: vi.fn(),
  getShopifyVariantDetail: vi.fn().mockResolvedValue(null),
  getInventoryAvailableAtLocation: vi.fn().mockResolvedValue(0),
  adjustInventoryAtLocation: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/shopify/inventory/locationMirror", () => ({
  upsertLocationStockRow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/shopify/restock/createProductFullFlow", () => ({
  createProductFullFlow: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/shopify/restock/physicalRestockPricing", () => ({
  resolvePhysicalRestockPricing: vi.fn(),
}));

vi.mock("@/shopify/restock/bussignyDeliveryMetafield", () => ({
  BUSSIGNY_LOCATION_ID: "gid://shopify/Location/111267971458",
  readShopifyDelivery48h: vi.fn(),
  writeShopifyDelivery48h: vi.fn().mockResolvedValue(undefined),
  ensureDelivery48hMetafieldDefinition: vi.fn().mockResolvedValue({ ok: true, created: false, id: "def-d48" }),
}));

vi.mock("@/shopify/restock/liquidationExpressPrice", () => ({
  readLiquidationExpressSurchargeChf: vi.fn().mockReturnValue(20),
  syncLiquidationExpressPriceMetafield: vi.fn().mockResolvedValue({ expressPrice: 149.9, changed: true }),
  restoreStxExpressPriceMetafield: vi.fn().mockResolvedValue({ expressPrice: 319, changed: true }),
  readShopifyExpressPriceMetafield: vi.fn().mockResolvedValue(null),
  writeShopifyExpressPriceMetafield: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/shopify/inventory/locationConfig", () => ({
  ONLINE_LOCATION: { id: "gid://shopify/Location/999" },
  LIQUIDATION_LOCATION_IDS: [
    "gid://shopify/Location/111267971458",
    "gid://shopify/Location/111267250562",
    "gid://shopify/Location/111272100226",
  ],
  isLiquidationPhysicalLocation: (id: string) =>
    [
      "gid://shopify/Location/111267971458",
      "gid://shopify/Location/111267250562",
      "gid://shopify/Location/111272100226",
    ].includes(id),
  isJmoneyPriceLockNote: (note?: string | null) =>
    /jmoney-kicks/i.test(String(note ?? "")),
  isJmoneyShopifyProduct: (tags?: string[] | null) =>
    (tags ?? []).some((t) => /^jmoney-kicks$/i.test(String(t ?? "").trim())),
  JMONEY_PRICE_LOCK_NOTE: "jmoney-kicks:price-lock",
}));

import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { loadPhysicalMirrorStockByGtin } from "@/shopify/inventory/physicalAvailability";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { createProductFullFlow } from "@/shopify/restock/createProductFullFlow";
import { resolvePhysicalRestockPricing } from "@/shopify/restock/physicalRestockPricing";
import {
  readShopifyDelivery48h,
  writeShopifyDelivery48h,
} from "@/shopify/restock/bussignyDeliveryMetafield";
import { convergeVariant } from "@/shopify/inventory/convergence";

const mockedQueryRaw = prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
const mockedStxFindFirst = prisma.supplierVariant.findFirst as unknown as ReturnType<typeof vi.fn>;
const mockedGraphQL = shopifyGraphQL as unknown as ReturnType<typeof vi.fn>;
const mockedMirror = loadPhysicalMirrorStockByGtin as unknown as ReturnType<typeof vi.fn>;
const mockedFindVariant = findShopifyVariantByGtin as unknown as ReturnType<typeof vi.fn>;
const mockedPricing = resolvePhysicalRestockPricing as unknown as ReturnType<typeof vi.fn>;
const mockedRead48h = readShopifyDelivery48h as unknown as ReturnType<typeof vi.fn>;
const mockedWrite48h = writeShopifyDelivery48h as unknown as ReturnType<typeof vi.fn>;
const mockedCreateProductFullFlow = createProductFullFlow as unknown as ReturnType<typeof vi.fn>;

const GTIN = "4550330121471";

function variantDetail(overrides: Record<string, unknown> = {}) {
  return {
    variantId: "gid://shopify/ProductVariant/1",
    productId: "gid://shopify/Product/1",
    productTitle: "Onitsuka Tiger Mexico 66 Yellow",
    productStatus: "ACTIVE",
    productHandle: "onitsuka-tiger-mexico-66-yellow",
    productTags: [] as string[],
    variantTitle: "37.5",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    sku: "1183A872-752-37.5",
    barcode: GTIN,
    price: 249,
    compareAtPrice: null,
    onSale: false,
    ...overrides,
  };
}

describe("convergeVariant — 48h/soldes coupled to liquidation lock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedMirror.mockResolvedValue(new Map([[GTIN, { qty: 2 }]]));
    mockedQueryRaw.mockResolvedValue([{ available: 2 }]);
    mockedFindVariant.mockResolvedValue({
      match: variantDetail(),
      ambiguous: false,
      rawMatches: [],
    });
    mockedGraphQL.mockResolvedValue({
      data: {
        productVariant: { metafield: { value: "false" } },
        metafieldsSet: { userErrors: [] },
        productVariantsBulkUpdate: { userErrors: [] },
      },
      errors: undefined,
    });
    mockedRead48h.mockResolvedValue(false);
  });

  it("Bussigny>0 WITHOUT manualLock → dropship, does not set delivery_48h", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 110,
      manualLock: false,
      manualPrice: null,
      manualStock: null,
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: null,
      cost: null,
      compareAt: null,
      sellPrice: null,
      source: "none",
    });

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("dropship");
    expect(mockedWrite48h).not.toHaveBeenCalled();
  });

  it("Bussigny>0 WITH manualLock + pricing → liquidation, sets delivery_48h=true", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 110,
      manualLock: true,
      manualPrice: 129.9,
      manualStock: null,
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 120,
      cost: 185.6,
      compareAt: 219,
      sellPrice: 129.9,
      source: "kickdb-live-size",
    });

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("liquidation");
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", true);
  });

  it("postPhysicalRestock at Lab without manualLock → liquidation even when mirror lags", async () => {
    mockedMirror.mockResolvedValue(new Map());
    mockedQueryRaw.mockResolvedValue([{ available: 0 }]);
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 110,
      manualLock: false,
      manualPrice: null,
      manualStock: null,
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 120,
      cost: 185.6,
      compareAt: 219,
      sellPrice: 129.9,
      source: "kickdb-live-size",
    });

    const result = await convergeVariant(GTIN, { postPhysicalRestock: true });

    expect(result.desired).toBe("liquidation");
    expect(mockedCreateProductFullFlow).not.toHaveBeenCalled();
  });

  it("Bussigny=0 → clears delivery_48h even when it was set", async () => {
    mockedMirror.mockResolvedValue(new Map());
    mockedQueryRaw.mockResolvedValue([{ available: 0 }]);
    mockedRead48h.mockResolvedValue(true);
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 110,
      manualLock: true,
      manualPrice: 129.9,
      manualStock: null,
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 120,
      cost: 185.6,
      compareAt: 219,
      sellPrice: 129.9,
      source: "kickdb-db",
    });

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("dropship");
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", false);
  });

  it("afterWebSale + liquidation lane empty + stale soldes price → reverts to dropship", async () => {
    mockedMirror.mockResolvedValue(new Map());
    mockedQueryRaw.mockResolvedValue([{ available: 0 }]);
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 139, compareAtPrice: 289 }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedStxFindFirst.mockResolvedValue(null);
    mockedPricing.mockResolvedValue({
      stockxRaw: 168,
      cost: 201.44,
      compareAt: 289,
      sellPrice: 149,
      source: "kickdb-live",
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(result.desired).toBe("dropship");
    expect(result.changes.some((c) => c.includes("compareAt cleared"))).toBe(true);
    expect(result.changes.some((c) => c.includes("deferred to post-sale KickDB upsert"))).toBe(
      true
    );
    expect(result.changes.some((c) => c.includes("reverted to dropship"))).toBe(false);
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ compareAtPrice?: string | null }> } | undefined;
      return vars?.variants?.[0] != null && "compareAtPrice" in (vars.variants[0] ?? {});
    });
    expect(priceWrites.some((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string; compareAtPrice?: string | null }> };
      return vars?.variants?.[0]?.price === "139.00" && vars?.variants?.[0]?.compareAtPrice == null;
    })).toBe(true);
  });

  it("restock:fixed-price lock keeps operator sell — does not rewrite StockX −30%", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 110,
      manualLock: true,
      manualPrice: 189,
      manualStock: null,
      manualNote: "restock:fixed-price compareAt=249.00",
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 189, compareAtPrice: 249, onSale: true }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 120,
      cost: 185.6,
      compareAt: 219,
      sellPrice: 129.9,
      source: "kickdb-live-size",
    });

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("liquidation");
    expect(prisma.supplierVariant.update).not.toHaveBeenCalled();
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites).toHaveLength(0);
    expect(result.changes.some((c) => c.includes("129.9"))).toBe(false);
  });

  it("Supreme boxers Bussigny stock — restores 49 retail, never soldes/delivery_48h", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-boxers",
      supplierVariantId: "stx_boxers",
      price: 55,
      manualLock: true,
      manualPrice: 39,
      manualStock: null,
      manualNote: "phase4:liquidation home=0 bussigny=2",
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({
        productId: "gid://shopify/Product/15074846179714",
        productTitle: "Supreme Hanes Boxer Briefs (4 Pack) Black",
        sku: "eadd2461-f6c4-45eb-86f8-83869bb034b3-M",
        price: 39,
        compareAtPrice: 129,
        onSale: true,
      }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 80,
      cost: 96,
      compareAt: 129,
      sellPrice: 67,
      source: "kickdb-live-size",
    });
    mockedRead48h.mockResolvedValue(true);

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("dropship");
    expect(prisma.supplierVariant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          manualLock: true,
          manualPrice: 49,
          manualNote: expect.stringMatching(/in-stock:fixed-price/),
        }),
      })
    );
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites.some((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string; compareAtPrice?: string | null }> };
      return vars?.variants?.[0]?.price === "49.00" && vars?.variants?.[0]?.compareAtPrice == null;
    })).toBe(true);
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", false);
    expect(mockedGraphQL.mock.calls.some((c) => String(c[0]).includes("soldes_48h"))).toBe(true);
    expect(result.changes.some((c) => c.includes("67"))).toBe(false);
  });

  it("Essential Hoodie warehouse stock — hard-locks 129 retail, never 59/89", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-hoodie",
      supplierVariantId: "stx_hoodie",
      price: 89,
      manualLock: true,
      manualPrice: 89,
      manualStock: null,
      manualNote: "phase4:liquidation home=0 warehouse=1",
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({
        productTitle: "Fear Of God Essentials Fleece Hoodie (FW24) Black",
        sku: "192HO246250F-S",
        price: 89,
        compareAtPrice: 219,
        onSale: true,
      }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 120,
      cost: 144,
      compareAt: 219,
      sellPrice: 89,
      source: "kickdb-live-size",
    });
    mockedRead48h.mockResolvedValue(true);

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("dropship");
    expect(prisma.supplierVariant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          manualLock: true,
          manualPrice: 69,
          manualNote: expect.stringMatching(/in-stock:fixed-price.*Essential Hoodie/i),
        }),
      })
    );
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites.some((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string; compareAtPrice?: string | null }> };
      return vars?.variants?.[0]?.price === "129.00" && vars?.variants?.[0]?.compareAtPrice == null;
    })).toBe(true);
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", false);
    expect(mockedGraphQL.mock.calls.some((c) => String(c[0]).includes("soldes_48h"))).toBe(true);
    expect(result.changes.some((c) => c.includes("89"))).toBe(false);
  });

  it("jmoney-kicks tag + Bussigny stock — keeps 99 retail, never STX −30% soldes", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-jmoney",
      supplierVariantId: "stx_mcqueen",
      price: 239,
      manualLock: true,
      manualPrice: 169,
      manualStock: null,
      manualNote: "phase4:liquidation home=0 bussigny=1",
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({
        productTags: ["jmoney-kicks", "New"],
        price: 99,
        compareAtPrice: 329,
        onSale: true,
      }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 200,
      cost: 240,
      compareAt: 329,
      sellPrice: 169,
      source: "kickdb-live-size",
    });
    mockedRead48h.mockResolvedValue(true);

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("dropship");
    expect(prisma.supplierVariant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          manualLock: true,
          manualPrice: 99,
          manualNote: "jmoney-kicks:price-lock",
        }),
      })
    );
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites.length).toBeGreaterThan(0);
    expect(priceWrites.some((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> };
      return vars?.variants?.[0]?.price === "99.00";
    })).toBe(true);
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", false);
    expect(mockedGraphQL.mock.calls.some((c) => String(c[0]).includes("soldes_48h"))).toBe(true);
    expect(result.changes.some((c) => c.includes("169"))).toBe(false);
  });

  it("price_locked + physical stock does not overwrite the shelf price", async () => {
    mockedGraphQL.mockResolvedValue({
      data: {
        productVariant: { metafield: { value: "true" } },
        metafieldsSet: { userErrors: [] },
        productVariantsBulkUpdate: { userErrors: [] },
      },
      errors: undefined,
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 99, compareAtPrice: 200, onSale: true }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 241.3,
      manualLock: true,
      manualPrice: 99,
      manualStock: null,
      manualNote: "restock:liquidation compareAt=200.00",
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 200,
      cost: 241.3,
      compareAt: 200,
      sellPrice: 50,
      siteSellPrice: 360,
      source: "stx-db",
    });

    const result = await convergeVariant(GTIN);

    expect(result.desired).toBe("liquidation");
    expect(result.changes.some((c) => c.includes("left locked"))).toBe(true);
    expect(prisma.supplierVariant.update).not.toHaveBeenCalled();
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites).toHaveLength(0);
    expect(result.changes.some((c) => c.includes("50.00"))).toBe(false);
  });

  it("physical stock 0 + liquidation lock unlocks and sets calcShopifySellPrice", async () => {
    mockedMirror.mockResolvedValue(new Map());
    mockedQueryRaw.mockResolvedValue([{ available: 0 }]);
    mockedRead48h.mockResolvedValue(true);
    mockedGraphQL.mockResolvedValue({
      data: {
        productVariant: { metafield: { value: "true" } },
        metafieldsSet: { userErrors: [] },
        productVariantsBulkUpdate: { userErrors: [] },
      },
      errors: undefined,
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 99, compareAtPrice: 200, onSale: true }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-1",
      supplierVariantId: "stx_v375",
      price: 241.3,
      manualLock: true,
      manualPrice: 99,
      manualStock: null,
      manualNote: "restock:liquidation compareAt=200.00",
      lastSyncAt: new Date(),
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 200,
      cost: 241.3,
      compareAt: 200,
      sellPrice: 100,
      siteSellPrice: 349,
      source: "stx-db",
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(result.desired).toBe("dropship");
    expect(result.changes.some((c) => c.includes("calcShopifySellPrice"))).toBe(true);
    expect(result.changes.some((c) => c.includes("price_locked=false"))).toBe(true);
    const priceWrites = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string; compareAtPrice?: string | null }> } | undefined;
      return vars?.variants?.[0]?.price != null;
    });
    expect(priceWrites.some((call) => {
      const vars = call[1] as { variants?: Array<{ price?: string; compareAtPrice?: string | null }> };
      return vars?.variants?.[0]?.price === "349.00" && vars?.variants?.[0]?.compareAtPrice == null;
    })).toBe(true);
    expect(mockedWrite48h).toHaveBeenCalledWith("gid://shopify/ProductVariant/1", false);
    const unlocks = mockedGraphQL.mock.calls.filter((call) => {
      const vars = call[1] as { metafields?: Array<{ key?: string; value?: string }> } | undefined;
      return vars?.metafields?.some((m) => m.key === "price_locked" && m.value === "false");
    });
    expect(unlocks.length).toBeGreaterThan(0);
  });

  it("afterWebSale + liquidation lane stock remains + soldes price → stays liquidation", async () => {
    mockedMirror.mockResolvedValue(new Map([[GTIN, { qty: 1 }]]));
    mockedQueryRaw.mockResolvedValue([{ available: 1 }]);
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 139, compareAtPrice: null }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedStxFindFirst.mockResolvedValue(null);
    mockedPricing.mockResolvedValue({
      stockxRaw: 168,
      cost: 201.44,
      compareAt: 289,
      sellPrice: 149,
      source: "kickdb-live",
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(result.desired).toBe("liquidation");
    expect(result.changes.some((c) => c.includes("reverted to dropship"))).toBe(false);
  });
});

describe("convergeVariant — fixed-price lane sold out", () => {
  const releasedLock = () =>
    (prisma.supplierVariant.update as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
      (call) => call[0]?.data?.manualLock === false && call[0]?.data?.manualPrice === null
    );
  const reLocked = () =>
    (prisma.supplierVariant.update as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
      (call) => call[0]?.data?.manualLock === true
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mockedMirror.mockResolvedValue(new Map());
    // `n` = global physical mirror row count (non-empty); `available` = per-GTIN qty (0).
    mockedQueryRaw.mockResolvedValue([{ available: 0, n: BigInt(250) }]);
    mockedRead48h.mockResolvedValue(false);
    mockedGraphQL.mockResolvedValue({
      data: {
        productVariant: { metafield: { value: "true" } },
        metafieldsSet: { userErrors: [] },
        productVariantsBulkUpdate: { userErrors: [] },
      },
      errors: undefined,
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({ price: 129 }),
      ambiguous: false,
      rawMatches: [],
    });
    mockedPricing.mockResolvedValue({
      stockxRaw: 200,
      cost: 241.3,
      compareAt: 200,
      sellPrice: 100,
      siteSellPrice: 349,
      source: "stx-db",
    });
  });

  it("in-stock:fixed-price lock, shelf empty, no manual units → lock lifted, automatic site price", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-fixed",
      supplierVariantId: "stx_fixed",
      price: 241.3,
      manualLock: true,
      manualPrice: 129,
      manualStock: null,
      manualNote: "in-stock:fixed-price FOG",
      lastSyncAt: new Date(),
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(result.desired).toBe("dropship");
    expect(releasedLock()).toBe(true);
    expect(reLocked()).toBe(false);
    expect(result.changes.some((c) => c.includes("price_locked=false"))).toBe(true);
    expect(result.changes.some((c) => c.includes("349.00"))).toBe(true);
  });

  it("empty physical mirror never reads as sold — fixed-price lock kept", async () => {
    mockedQueryRaw.mockResolvedValue([{ available: 0, n: BigInt(0) }]);
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-fixed",
      supplierVariantId: "stx_fixed",
      price: 241.3,
      manualLock: true,
      manualPrice: 129,
      manualStock: null,
      manualNote: "in-stock:fixed-price FOG",
      lastSyncAt: new Date(),
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(releasedLock()).toBe(false);
    expect(result.warnings.some((w) => w.includes("fixed-price lock kept"))).toBe(true);
  });

  it("manual units still claimed → lock kept (sweep decides with the shelf)", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-fixed",
      supplierVariantId: "stx_fixed",
      price: 241.3,
      manualLock: true,
      manualPrice: 129,
      manualStock: 3,
      manualNote: "in-stock:fixed-price FOG",
      lastSyncAt: new Date(),
    });

    await convergeVariant(GTIN, { afterWebSale: true });

    expect(releasedLock()).toBe(false);
  });

  it("registry lane (Essentials hoodie) with shelf empty → not re-locked at 129, lock lifted", async () => {
    mockedStxFindFirst.mockResolvedValue({
      id: "sv-hoodie",
      supplierVariantId: "stx_hoodie",
      price: 89,
      manualLock: true,
      manualPrice: 129,
      manualStock: null,
      manualNote: "in-stock:fixed-price Essentials",
      lastSyncAt: new Date(),
    });
    mockedFindVariant.mockResolvedValue({
      match: variantDetail({
        productTitle: "Fear Of God Essentials Fleece Hoodie (FW24) Black",
        sku: "192HO246250F-S",
        price: 129,
      }),
      ambiguous: false,
      rawMatches: [],
    });

    const result = await convergeVariant(GTIN, { afterWebSale: true });

    expect(result.desired).toBe("dropship");
    expect(reLocked()).toBe(false);
    expect(releasedLock()).toBe(true);
    expect(result.warnings.some((w) => w.includes("fixed price released to dropship"))).toBe(true);
  });
});
