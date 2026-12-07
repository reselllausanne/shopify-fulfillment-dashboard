import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as locations from "../locations";
import { getOverview } from "../overview";
import * as putaway from "../putaway";
import * as units from "../units";
import { HAS_DB, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("storage zone: a free-form place that keeps pairs, without rack or level", () => {
  it("is created from the zones screen, with a free label, numbered per site, no rack coordinates", async () => {
    const w = await makeWorld();
    const zone = await locations.createSpecialLocation(w.db, { siteId: w.site.id, kind: "STORAGE", label: "PALETTE-1" });
    expect(zone).toMatchObject({ kind: "STORAGE", holdsUnits: true, shortCode: "PALETTE-1", capacity: null, status: "ACTIVE", sector: null, rackNo: null, levelNo: null });
    expect(zone.code).toBe(`${w.site.code}-STO-01`);
    const second = await locations.createSpecialLocation(w.db, { siteId: w.site.id, kind: "STORAGE", capacity: 40 });
    expect(second).toMatchObject({ code: `${w.site.code}-STO-02`, capacity: 40 });
    // The printed code is a location code the scanner recognises.
    expect((await locations.resolveLocationCode(w.db, zone.code))?.id).toBe(zone.id);
    // It shows in the zones list, never among the rack levels.
    const structure = await locations.getSiteStructure(w.db, w.site.id);
    expect(structure.special.map((z) => z.code)).toContain(zone.code);
    expect(structure.totals.levels).toBe(w.levels.length);
  });

  it("takes a received box through putaway, counts as shelved stock, and leaving it needs a reason", async () => {
    const w = await makeWorld();
    const zone = await locations.createSpecialLocation(w.db, { siteId: w.site.id, kind: "STORAGE", label: "PALETTE-1" });
    const batch = await makeReceivingBatch(w);
    const item = await makeItem(w.db);
    const { unit } = await receiveOne(w, batch.id, item.id);

    const done = await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: unit.id, locationId: zone.id }, w.ctx);
    expect(done.result).toBe("MOVED");
    const stored = await units.getUnitSummary(w.db, unit.id);
    expect(stored).toMatchObject({ currentLocationId: zone.id, currentLocationKind: "STORAGE", presence: "PRESENT" });
    expect((await locations.getLocation(w.db, zone.id)).occupiedCount).toBe(1);
    expect((await getOverview(w.db, w.site.id)).stock).toMatchObject({ present: 1, shelved: 1, atTemporary: 0 });

    // Out of a storage place like out of a level: an explicit reason.
    await expectCode(putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.cart.id }, w.ctx), "INVALID_INPUT");
    const back = await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.cart.id, reason: "Reprise pour contrôle" }, w.ctx);
    expect(back.result).toBe("MOVED");
    expect((await locations.getLocation(w.db, zone.id)).occupiedCount).toBe(0);
  });

  it("is never proposed automatically, but a stock take can count a pair straight into it", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 1 });
    const zone = await locations.createSpecialLocation(w.db, { siteId: w.site.id, kind: "STORAGE", label: "PALETTE-1" });
    // Fill the only level: the next box has no automatic place, the storage zone is not offered in its stead.
    const batch = await makeReceivingBatch(w);
    const item = await makeItem(w.db);
    const first = await receiveOne(w, batch.id, item.id);
    const second = await receiveOne(w, batch.id, item.id);
    await putaway.proposeDestinations(w.db, { siteId: w.site.id }, w.ctx);
    const proposals = await w.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehousePutawayTask" WHERE "proposedLocationId" = ${zone.id}`;
    expect(proposals[0].n).toBe(0);
    expect(first.unit.id).not.toBe(second.unit.id);

    const take = await batches.createBatch(
      w.db,
      { siteId: w.site.id, kind: "STOCK_TAKE", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, title: "Reprise" },
      w.ctx
    );
    const { session } = await batches.openCountSession(w.db, { batchId: take.id, locationId: zone.id }, w.ctx);
    const counted = await batches.stockTakeCreateUnit(w.db, { opKey: op("st"), sessionId: session.id, itemId: item.id }, w.ctx);
    expect(counted.unit).toMatchObject({ currentLocationId: zone.id, presence: "PRESENT" });
    expect((await locations.getLocation(w.db, zone.id)).occupiedCount).toBe(1);
  });
});
