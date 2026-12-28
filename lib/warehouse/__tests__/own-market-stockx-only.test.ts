import { afterEach, describe, expect, it } from "vitest";
import { atStockxPrice, marketForItems, OWN_PRICING_SCOPE, setMarketOffersReader } from "@/lib/warehouse/pricing";

// Fake connection: the item has one barcode, no style code; KickDB knows no sister code.
const conn: any = {
  $queryRaw: async (q: { sql: string }) => {
    if (q.sql.includes('"WarehouseItemAlias"')) return [{ itemId: "item1", value: "196608235903" }];
    if (q.sql.includes('FROM "WarehouseItem"')) return [{ id: "item1", styleCode: null, sizeEu: null, sizeLabel: null }];
    return [];
  },
};

describe("market for our own stock = StockX only (owner 2026-12-22)", () => {
  afterEach(() => setMarketOffersReader(null));

  it("ignores supplier purchase prices for our own stock, keeps them for a depositor", async () => {
    setMarketOffersReader(async () => [
      { gtin: "196608235903", price: "150.00", providerKey: "STX_196608235903", lastSyncAt: null },
      { gtin: "196608235903", price: "80.00", providerKey: "WEL_196608235903", lastSyncAt: null },
    ]);
    const own = await marketForItems(conn, ["item1"], { partnerId: OWN_PRICING_SCOPE });
    expect(own.item1).toMatchObject({ lowest: 150, providerKey: "STX_196608235903", offers: 1 });
    const depositor = await marketForItems(conn, ["item1"], {});
    expect(depositor.item1).toMatchObject({ lowest: 80, offers: 2 });
  });
});

describe("our own pairs next to a GOAT price", () => {
  const offers = ["stx_a", "stx_b", "stx_c"].map((supplierVariantId) => ({ gtin: "1", price: "193", providerKey: "STX_1", lastSyncAt: null, supplierVariantId }));
  const conn = (rows: unknown[], table = true) => {
    const answers = [[{ ok: table }], rows];
    return { $queryRaw: async () => answers.shift() } as never;
  };
  it("follow StockX: its own price back, nothing where nobody sells the size there", async () => {
    const r = await atStockxPrice(conn([{ variantId: "a", price: "251.4" }, { variantId: "b", price: null }]), offers);
    expect(r.map((o) => [o.supplierVariantId, o.price])).toEqual([["stx_a", "251.4"], ["stx_c", "193"]]);
  });
  it("before the GOAT table exists, nothing changes", async () => {
    expect(await atStockxPrice(conn([], false), offers)).toEqual(offers);
  });
});
