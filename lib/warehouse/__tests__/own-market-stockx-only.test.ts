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

  it("ignores supplier purchase prices for our own stock, keeps them when nobody is named", async () => {
    setMarketOffersReader(async () => [
      { gtin: "196608235903", price: "150.00", providerKey: "STX_196608235903", lastSyncAt: null },
      { gtin: "196608235903", price: "80.00", providerKey: "WEL_196608235903", lastSyncAt: null },
    ]);
    const own = await marketForItems(conn, ["item1"], { partnerId: OWN_PRICING_SCOPE });
    expect(own.item1).toMatchObject({ lowest: 150, providerKey: "STX_196608235903", offers: 1 });
    const all = await marketForItems(conn, ["item1"], {});
    expect(all.item1).toMatchObject({ lowest: 80, offers: 2 });
  });
});

describe("market for a depositor = what a customer can buy elsewhere (28.12.2026)", () => {
  afterEach(() => setMarketOffersReader(null));
  const withPartners: any = {
    $queryRaw: async (q: { sql: string }) => {
      if (q.sql.includes('FROM "Partner" WHERE')) return [{ key: "TONY" }];
      if (q.sql.includes('FROM "Partner"')) return [{ key: "TONY" }, { key: "NER" }];
      return conn.$queryRaw(q);
    },
  };
  const offer = (providerKey: string | null, price: string, supplierVariantId?: string) => ({ gtin: "196608235903", price, providerKey, lastSyncAt: null, supplierVariantId });
  const lowest = async (offers: ReturnType<typeof offer>[]) => {
    setMarketOffersReader(async () => offers);
    return (await marketForItems(withPartners, ["item1"], { partnerId: "tony-id" })).item1?.lowest ?? null;
  };

  it("never a wholesaler's purchase price (GLD 49.50 shown as « autre vendeur »)", async () => {
    expect(await lowest([offer("GLD_1", "49.50"), offer("STX_1", "120.00")])).toBe(120);
    expect(await lowest([offer("GLD_1", "49.50")])).toBeNull();
  });

  it("never our own warehouse row, which carries the depositor's own price: an automatic price would follow itself down", async () => {
    expect(await lowest([offer("WHS_1", "139.20"), offer("STX_1", "140.60")])).toBe(140.6);
  });

  it("another partner counts, and a StockX row without provider key is recognised by its variant id", async () => {
    expect(await lowest([offer("NER_1", "98.00"), offer("STX_1", "120.00")])).toBe(98);
    expect(await lowest([offer(null, "90.82", "stx_abc"), offer(null, "50.00", "golden:22681")])).toBe(90.82);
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
