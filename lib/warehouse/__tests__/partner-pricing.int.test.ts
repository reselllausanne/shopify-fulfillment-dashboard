import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import * as pricing from "../pricing";
import { HAS_DB, closeTestDb, makeItem, makeReceivingBatch, makeWorld, op, randomGtin, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);
const sys = { role: "system" as const, operatorId: null, stationId: null };

async function setup(w: World, count = 2) {
  const item = await makeItem(w.db);
  const batch = await makeReceivingBatch(w);
  for (let i = 0; i < count; i += 1) await receiveOne(w, batch.id, item.id);
  return item;
}
const offer = (w: World, gtin: string, price: number, stock = 3) =>
  w.db.$executeRaw`INSERT INTO "SupplierVariant" ("id","supplierVariantId","supplierSku","gtin","price","stock","updatedAt")
    VALUES (${randomUUID()}, ${`stx_${randomUUID()}`}, ${`SKU-${randomUUID().slice(0, 8)}`}, ${gtin}, ${price}, ${stock}, now())`;
const gtinOf = async (w: World, itemId: string) => (await w.db.$queryRaw<{ value: string }[]>`SELECT "value" FROM "WarehouseItemAlias" WHERE "itemId" = ${itemId} AND "namespace" = 'GTIN'`)[0].value;
const base = (w: World, itemId: string, mode: pricing.PartnerPricingMode, value: number) => ({ partnerId: w.partner.id, itemIds: [itemId], mode, value });

d("the depositor sets his own prices", () => {
  it("fixed price: every pair of the variant gets it, fees and net follow the agreement (10 % + 5)", async () => {
    const w = await makeWorld();
    const item = await setup(w, 2);
    const r = await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "FIXED", 200) }, sys);
    expect(r).toMatchObject({ updated: 1, units: 2 });
    const rows = await pricing.listPartnerPrices(w.db, { partnerId: w.partner.id });
    expect(rows.items.map((x) => [x.publicPrice, x.sellerNet, x.fees])).toEqual([["200.00", "175.00", "25.00"], ["200.00", "175.00", "25.00"]]);
  });

  it("wanted net: the public price is derived so that the depositor receives that amount", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "NET", 175) }, sys);
    const [row] = (await pricing.listPartnerPrices(w.db, { partnerId: w.partner.id })).items;
    expect(row.publicPrice).toBe("200.00");
    expect(row.sellerNet).toBe("175.00");
  });

  it("percent change moves the current price; a variant without price is left alone, with the reason", async () => {
    const w = await makeWorld();
    const priced = await setup(w, 1);
    const fresh = await setup(w, 1);
    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, priced.id, "FIXED", 100) }, sys);
    const r = await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), partnerId: w.partner.id, itemIds: [priced.id, fresh.id], mode: "PERCENT", value: -10 }, sys);
    expect(r.updated).toBe(1);
    expect(r.lines.find((l) => l.itemId === priced.id)?.newPublicPrice).toBe("90.00");
    expect(r.lines.find((l) => l.itemId === fresh.id)?.skipped).toMatch(/Pas de prix actuel/);
  });

  it("market: lowest in-stock offer of the same GTIN, with an offset; nothing found = skipped, never invented", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const other = await setup(w, 1);
    const gtin = await gtinOf(w, item.id);
    await offer(w, gtin, 180);
    await offer(w, gtin, 150);
    await offer(w, gtin, 90, 0); // out of stock: ignored
    const market = await pricing.marketForItems(w.db, [item.id, other.id]);
    expect(market[item.id]).toMatchObject({ lowest: 150, offers: 2 });
    expect(market[other.id]).toBeUndefined();

    const pv = await pricing.previewPartnerPricing(w.db, { partnerId: w.partner.id, itemIds: [item.id, other.id], mode: "MARKET", value: -3 });
    expect(pv.lines.find((l) => l.itemId === item.id)).toMatchObject({ newPublicPrice: "146.00", market: 150 });
    expect(pv.lines.find((l) => l.itemId === other.id)?.skipped).toMatch(/Aucun prix du marché/);
    // Preview writes nothing.
    expect((await pricing.listPartnerPrices(w.db, { partnerId: w.partner.id })).items.every((x) => x.publicPrice === null)).toBe(true);
    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "MARKET", -3) }, sys);
    expect((await pricing.listPartnerPrices(w.db, { partnerId: w.partner.id, itemId: item.id })).items[0].priceSource).toBe("PARTNER_MARKET");
  });

  it("offers can come from another database (injected reader); a failing reader shows no price instead of failing", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const gtin = await gtinOf(w, item.id);
    try {
      pricing.setMarketOffersReader(async (gtins) => (gtins.includes(gtin) ? [{ gtin, price: "130.65", providerKey: "STX_1", lastSyncAt: null }] : []));
      expect((await pricing.marketForItems(w.db, [item.id]))[item.id]).toMatchObject({ lowest: 130.65, providerKey: "STX_1" });
      pricing.setMarketOffersReader(async () => Promise.reject(new Error("db down")));
      expect(await pricing.marketForItems(w.db, [item.id])).toEqual({});
    } finally {
      pricing.setMarketOffersReader(null);
    }
  });

  it("a partner never prices pairs he does not own, and the same action key is applied once", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const stranger = { ...base(w, item.id, "FIXED", 50), partnerId: randomUUID() };
    expect((await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...stranger }, sys)).updated).toBe(0);
    const key = op("pp");
    await pricing.applyPartnerPricing(w.db, { opKey: key, ...base(w, item.id, "FIXED", 120) }, sys);
    const again = await pricing.applyPartnerPricing(w.db, { opKey: key, ...base(w, item.id, "FIXED", 120) }, sys);
    expect(again.updated).toBe(1);
    await expect(pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "FIXED", -4) }, sys)).rejects.toThrow();
  });
});
