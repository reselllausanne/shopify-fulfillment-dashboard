import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import * as partnerView from "../partnerView";
import * as pricing from "../pricing";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, makeItem, makeReceivingBatch, makeWorld, op, randomGtin, receiveOne, type World } from "./harness";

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

  it("no agreement is needed to set prices: the 10 % default applies and the default agreement is created", async () => {
    const w = await makeWorld();
    const item = await setup(w, 2);
    await w.db.$executeRaw`DELETE FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${w.partner.id}`;
    const pv = await pricing.previewPartnerPricing(w.db, { partnerId: w.partner.id, itemIds: [item.id], mode: "NET", value: 90 });
    expect(pv.lines[0]).toMatchObject({ newPublicPrice: "100.00", newSellerNet: "90.00", skipped: null });
    const r = await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "NET", 90) }, sys);
    expect(r).toMatchObject({ updated: 1, units: 2 });
    const rows = await w.db.$queryRaw<{ status: string; saleAllowed: boolean }[]>`SELECT "status"::text AS "status", "saleAllowed" FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${w.partner.id}`;
    expect(rows).toEqual([{ status: "ACTIVE", saleAllowed: true }]);

    // An agreement ended by staff is not reopened; the price is still accepted.
    await w.db.$executeRaw`UPDATE "WarehouseDepositAgreement" SET "status" = 'ENDED' WHERE "partnerId" = ${w.partner.id}`;
    expect(await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "NET", 180) }, sys)).toMatchObject({ updated: 1, units: 2 });
    expect(await w.db.$queryRaw`SELECT 1 AS ok FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${w.partner.id} AND "status" = 'ACTIVE'`).toEqual([]);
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

  it("the depositor's own feed is not his market: his NER_… offer of the same pair is left out", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const gtin = await gtinOf(w, item.id);
    const [p] = await w.db.$queryRawUnsafe<{ key: string }[]>(`SELECT "key" FROM "Partner" WHERE "id" = $1`, w.partner.id);
    try {
      pricing.setMarketOffersReader(async () => [
        { gtin, price: "107.00", providerKey: `${p.key}_${gtin}`, lastSyncAt: null },
        { gtin, price: "138.40", providerKey: "STX_1", lastSyncAt: null },
      ]);
      // Seen from the warehouse, the lowest offer is his feed; seen from his prices, it is StockX.
      expect((await pricing.marketForItems(w.db, [item.id]))[item.id]).toMatchObject({ lowest: 107 });
      expect((await pricing.marketForItems(w.db, [item.id], { partnerId: w.partner.id }))[item.id]).toMatchObject({ lowest: 138.4, providerKey: "STX_1" });
      const pv = await pricing.previewPartnerPricing(w.db, { partnerId: w.partner.id, itemIds: [item.id], mode: "UNDERCUT_CHF", value: 1 });
      expect(pv.lines[0]).toMatchObject({ market: 138.4, newPublicPrice: "137.40" });
      // Only his own feed: no market price, never his own price as the reference.
      pricing.setMarketOffersReader(async () => [{ gtin, price: "107.00", providerKey: `${p.key.toLowerCase()}_${gtin}`, lastSyncAt: null }]);
      expect(await pricing.marketForItems(w.db, [item.id], { partnerId: w.partner.id })).toEqual({});
    } finally {
      pricing.setMarketOffersReader(null);
    }
  });

  it("automatic undercut: CHF or %, rounded to 5 centimes, never under the minimum", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const gtin = await gtinOf(w, item.id);
    await offer(w, gtin, 130.65);
    const pr = () => pricing.listPartnerPrices(w.db, { partnerId: w.partner.id }).then((r) => r.items[0].publicPrice);
    const auto = (mode: "UNDERCUT_CHF" | "UNDERCUT_PCT", value: number, floor: number | null) =>
      pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, mode, value), floor }, sys);

    await auto("UNDERCUT_CHF", 1, null);
    expect(await pr()).toBe("129.65");
    await auto("UNDERCUT_PCT", 5, null);
    expect(await pr()).toBe("124.10"); // 130.65 x 0.95 = 124.1175, to the nearest 5 centimes. Floor is 30 % under (91.45), not reached.
  });

  it("auto follows the market and never goes more than 30 % under it; a market move is followed once, without noise", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const gtin = await gtinOf(w, item.id);
    await offer(w, gtin, 150);
    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "UNDERCUT_CHF", 1) }, sys);
    const price = async () => (await pricing.listPartnerPrices(w.db, { partnerId: w.partner.id })).items[0].publicPrice;
    expect(await price()).toBe("149.00");
    expect((await pricing.listPricingRules(w.db, w.partner.id, [item.id]))[item.id]).toMatchObject({ mode: "UNDERCUT_CHF", amount: "1.00", floor: "105.00" });

    await offer(w, gtin, 90); // a rival far below: 1 CHF under is 89, the 30 % floor is 63, so the price follows
    expect(await pricing.refreshAutoPrices(w.db, w.partner.id, { force: true })).toEqual({ changed: 1 });
    expect(await price()).toBe("89.00");
    expect(await pricing.refreshAutoPrices(w.db, w.partner.id, { force: true })).toEqual({ changed: 0 }); // already there: nothing rewritten

    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "FIXED", 140) }, sys);
    expect(await pricing.listPricingRules(w.db, w.partner.id, [item.id])).toEqual({});
    expect(await pricing.refreshAutoPrices(w.db, w.partner.id, { force: true })).toEqual({ changed: 0 });
    expect(await price()).toBe("140.00");
  });

  it("filter priced / unpriced, payout value, and a wanted payout as a one-line price", async () => {
    const w = await makeWorld();
    const a = await setup(w, 1);
    const b = await setup(w, 1);
    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, a.id, "NET", 175) }, sys);
    const ids = async (priced?: "PRICED" | "UNPRICED") => (await partnerView.listPartnerStockByItem(w.db, w.partner.id, { priced })).items.map((g) => g.itemId);
    expect(await ids("PRICED")).toEqual([a.id]);
    expect(await ids("UNPRICED")).toEqual([b.id]);
    expect((await ids()).sort()).toEqual([a.id, b.id].sort());
    const summary = await partnerView.getPartnerStockSummary(w.db, w.partner.id);
    expect(summary.payoutValue).toEqual([{ currency: "CHF", amount: "175.00", units: 1 }]);
  });

  it("an accepted depositor's pair reads « Retenue » while its control is pending, « Prix à saisir » once controlled, « En vente » once priced", async () => {
    const w = await makeWorld();
    const item = await setup(w, 1);
    const read = async () => {
      const [u] = (await partnerView.listPartnerUnits(w.db, w.partner.id, { limit: 10 })).items;
      return { id: u.id, status: u.status, label: u.statusLabel };
    };
    const pending = await read();
    expect(pending).toMatchObject({ status: "BLOCKED", label: "Retenue" });

    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: pending.id, qcState: "PASSED" }, w.ctx);
    expect(await read()).toMatchObject({ status: "STORED", label: "Prix à saisir" });
    // « Stockage seul » (the reception default) is no longer what the depositor reads, nor what keeps the pair out.
    expect((await units.getUnitSummary(w.db, pending.id)).saleState).toBe("STORAGE_ONLY");

    await pricing.applyPartnerPricing(w.db, { opKey: op("pp"), ...base(w, item.id, "FIXED", 200) }, sys);
    expect(await read()).toMatchObject({ status: "SALE_AUTHORIZED", label: "En vente" });

    const summary = await partnerView.getPartnerStockSummary(w.db, w.partner.id);
    expect(summary).toMatchObject({ saleAuthorized: 1, stored: 0, blocked: 0 });
    expect(summary).not.toHaveProperty("inControl");

    // Blocking the pair holds it back again, whatever its price.
    await units.setUnitSaleState(w.db, { opKey: op("sale"), unitId: pending.id, saleState: "BLOCKED" }, admin);
    expect(await read()).toMatchObject({ status: "BLOCKED", label: "Retenue" });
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
