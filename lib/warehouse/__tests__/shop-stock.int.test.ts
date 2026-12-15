import { afterAll, describe, expect, it } from "vitest";
import * as putaway from "../putaway";
import * as sales from "../sales";
import * as shopStock from "../shopStock";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, makeItem, makeReceivingBatch, makeWorld, op, randomGtin, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);

/** One of the shop's own pairs, received, checked, put on a level; sellable when asked. */
async function ownPair(w: World, itemId: string, opts: { sellable?: boolean } = {}) {
  const batch = await makeReceivingBatch(w, { flow: "OWN_STOCK", ownerKind: "OWN", ownerPartnerId: null });
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[0].id, reason: "Rangement test" }, w.ctx);
  if (opts.sellable) await units.setUnitSaleState(w.db, { opKey: op("sale"), unitId: unit.id, saleState: "SALE_AUTHORIZED" }, admin);
  return unit;
}

d("stock against the shop — what the shelves can sell", () => {
  afterAll(async () => {
    shopStock.setShopStockSource(null);
    await closeTestDb();
  });

  it("counts sellable, stored-only and reserved pairs per article, and reads nothing but its own tables", async () => {
    const w = await makeWorld({ capacity: 20 });
    const gtin = randomGtin();
    const item = await makeItem(w.db, { gtin, name: "Paire comptée" });
    const a = await ownPair(w, item.id, { sellable: true });
    await ownPair(w, item.id, { sellable: true });
    await ownPair(w, item.id);
    const reserved = await ownPair(w, item.id, { sellable: true });
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: reserved.id, channel: "TESTSHOP", orderRef: "#1", lineRef: `line-${reserved.id}` }, w.ctx);

    const mine = (await shopStock.listWarehouseStockItems(w.db)).find((i) => i.itemId === item.id)!;
    expect(mine).toMatchObject({ authorizedOwn: 2, authorizedPartner: 0, storageOnlyOwn: 1, storageOnlyPartner: 0, held: 0, reserved: 1 });
    expect(mine.gtins).toContain(gtin);

    // A pair in quarantine is held back.
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: a.id, qcState: "QUARANTINE", reason: "boîte ouverte" }, w.ctx);
    const after = (await shopStock.listWarehouseStockItems(w.db)).find((i) => i.itemId === item.id)!;
    expect(after.authorizedOwn).toBe(1);
    expect(after.held).toBe(1);
  });

  it("shows no comparison when the shop's stock cannot be read", async () => {
    const w = await makeWorld();
    shopStock.setShopStockSource(null);
    expect(await shopStock.getShopStockGaps(w.db)).toMatchObject({ available: false });
    shopStock.setShopStockSource(async () => Promise.reject(new Error("db down")));
    expect(await shopStock.getShopStockGaps(w.db)).toMatchObject({ available: false });
    shopStock.setShopStockSource(async () => ({ lines: [], seenAt: null }));
    const empty = await shopStock.getShopStockGaps(w.db);
    expect(empty.available).toBe(false);
    if (!empty.available) expect(empty.reason).toMatch(/copie/);
  });

  it("compares with the lines the application hands over", async () => {
    const w = await makeWorld({ capacity: 20 });
    const gtin = randomGtin();
    const item = await makeItem(w.db, { gtin, name: "Paire en vente" });
    await ownPair(w, item.id, { sellable: true });
    await ownPair(w, item.id, { sellable: true });
    const stranger = randomGtin();
    shopStock.setShopStockSource(async () => ({
      seenAt: "2026-12-08T03:00:00.000Z",
      lines: [
        { gtin: `0${gtin}`, sku: "SKU-1", name: null, sizeLabel: null, locationName: "Warehouse Bussigny", available: 1 },
        { gtin: stranger, sku: "SKU-2", name: "Inconnue de l'entrepôt", sizeLabel: "40", locationName: "Warehouse Bussigny", available: 3 },
      ],
    }));
    const gaps = await shopStock.getShopStockGaps(w.db, { scope: "AUTHORIZED" });
    expect(gaps.available).toBe(true);
    if (!gaps.available) return;
    expect(gaps.seenAt).toBe("2026-12-08T03:00:00.000Z");
    expect(gaps.rows.find((r) => r.itemId === item.id)).toMatchObject({ kind: "SHOP_SHOWS_LESS", gap: 1, sku: "SKU-1", counted: 2, warehouse: { authorizedOwn: 2 }, shop: { total: 1 } });
    expect(gaps.rows.find((r) => r.gtin === stranger)).toMatchObject({ kind: "NOT_IN_WAREHOUSE", gap: -3, name: "Inconnue de l'entrepôt" });
    expect(gaps.locations).toEqual([{ name: "Warehouse Bussigny", available: 4 }]);

    // One location only; a name the shop does not have compares every location.
    shopStock.setShopStockSource(async () => ({
      seenAt: "2026-12-08T03:00:00.000Z",
      lines: [
        { gtin, sku: "SKU-1", name: null, sizeLabel: null, locationName: "Warehouse Bussigny", available: 1 },
        { gtin, sku: "SKU-1", name: null, sizeLabel: null, locationName: "Autre magasin", available: 5 },
      ],
    }));
    const here = await shopStock.getShopStockGaps(w.db, { scope: "AUTHORIZED", location: "Warehouse Bussigny" });
    if (!here.available) throw new Error("comparaison attendue");
    expect(here.location).toBe("Warehouse Bussigny");
    expect(here.rows.find((r) => r.itemId === item.id)).toMatchObject({ kind: "SHOP_SHOWS_LESS", shop: { total: 1 } });
    expect(here.locations).toEqual([{ name: "Autre magasin", available: 5 }, { name: "Warehouse Bussigny", available: 1 }]);
    const unknown = await shopStock.getShopStockGaps(w.db, { scope: "AUTHORIZED", location: "Nulle part" });
    if (!unknown.available) throw new Error("comparaison attendue");
    expect(unknown.location).toBeNull();
    expect(unknown.rows.find((r) => r.itemId === item.id)).toMatchObject({ kind: "SHOP_SHOWS_MORE", shop: { total: 6 } });
  });
});
