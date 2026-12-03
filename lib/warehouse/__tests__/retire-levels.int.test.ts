import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as locations from "../locations";
import { HAS_DB, admin, closeTestDb, expectCode, makeItem, makeWorld, op } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("retiring several levels at once (a rack, an aisle, a mistaken generation)", () => {
  it("retires the whole rack in one gesture; codes keep resolving, nothing is proposed or listed any more", async () => {
    const w = await makeWorld({ racksPerRow: 2, levelsPerRack: 3 });
    expect(w.levels).toHaveLength(6);
    const rack1 = w.levels.filter((l) => l.rackNo === 1);
    expect(rack1).toHaveLength(3);

    const r = await locations.retireLevels(w.db, { ids: rack1.map((l) => l.id), reason: "Rack de test démonté" }, admin);
    expect(r).toMatchObject({ retired: 3, alreadyRetired: 0, releasedReservations: 0 });

    // The scanner still resolves the printed code, and says it is retired.
    const resolved = await locations.resolveLocationCode(w.db, rack1[0].code);
    expect(resolved).toMatchObject({ id: rack1[0].id, status: "RETIRED", statusReason: "Rack de test démonté" });
    expect(() => locations.assertLocationUsable(resolved!)).toThrow(/retiré/);

    // Screens that browse live addresses no longer show it; the structure no longer counts it.
    const live = await locations.listLocations(w.db, { siteId: w.site.id, kinds: ["LEVEL"], hideRetired: true, limit: 200 });
    expect(live.items.map((l) => l.id).sort()).toEqual(w.levels.filter((l) => l.rackNo === 2).map((l) => l.id).sort());
    const all = await locations.listLocations(w.db, { siteId: w.site.id, kinds: ["LEVEL"], limit: 200 });
    expect(all.items).toHaveLength(6);
    expect((await locations.getSiteStructure(w.db, w.site.id)).totals.levels).toBe(3);

    // Idempotent: asking again changes nothing.
    expect(await locations.retireLevels(w.db, { ids: rack1.map((l) => l.id), reason: "Rack de test démonté" }, admin)).toMatchObject({ retired: 0, alreadyRetired: 3 });
  });

  it("is all-or-nothing: one occupied level refuses the whole request and names it", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 3 });
    const item = await makeItem(w.db);
    const batch = await batches.createBatch(
      w.db,
      { siteId: w.site.id, kind: "STOCK_TAKE", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, title: "Reprise" },
      w.ctx
    );
    const { session } = await batches.openCountSession(w.db, { batchId: batch.id, locationId: w.levels[1].id }, w.ctx);
    await batches.stockTakeCreateUnit(w.db, { opKey: op("st"), sessionId: session.id, itemId: item.id }, w.ctx);

    // The level is being counted AND holds a pair: refused, nothing retired anywhere.
    const refused = await expectCode(locations.retireLevels(w.db, { ids: w.levels.map((l) => l.id), reason: "Ménage" }, admin), "LOCATION_NOT_USABLE");
    expect(refused.details.codes).toEqual([w.levels[1].code]);
    const after = await locations.listLocations(w.db, { siteId: w.site.id, kinds: ["LEVEL"], limit: 200 });
    expect(after.items.every((l) => l.status === "ACTIVE")).toBe(true);

    // Even once the count is closed, the pair still blocks the level, not its empty neighbours.
    await batches.closeCountSession(w.db, { sessionId: session.id }, w.ctx);
    await expectCode(locations.retireLevels(w.db, { ids: w.levels.map((l) => l.id), reason: "Ménage" }, admin), "LOCATION_NOT_USABLE");
    const empty = [w.levels[0].id, w.levels[2].id];
    expect(await locations.retireLevels(w.db, { ids: empty, reason: "Ménage" }, admin)).toMatchObject({ retired: 2 });
  });

  it("refuses an open count on an empty level, structure rows, unknown ids and a missing reason", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 2 });
    const batch = await batches.createBatch(
      w.db,
      { siteId: w.site.id, kind: "STOCK_TAKE", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, title: "Reprise" },
      w.ctx
    );
    await batches.openCountSession(w.db, { batchId: batch.id, locationId: w.levels[0].id }, w.ctx);
    await expectCode(locations.retireLevels(w.db, { ids: [w.levels[0].id], reason: "Ménage" }, admin), "LOCATION_NOT_USABLE");

    const racks = await locations.listLocations(w.db, { siteId: w.site.id, kinds: ["RACK"] });
    await expectCode(locations.retireLevels(w.db, { ids: [racks.items[0].id], reason: "Ménage" }, admin), "INVALID_INPUT");
    await expectCode(locations.retireLevels(w.db, { ids: ["inconnu"], reason: "Ménage" }, admin), "NOT_FOUND");
    await expectCode(locations.retireLevels(w.db, { ids: [w.levels[1].id], reason: " " }, admin), "INVALID_INPUT");
    await expectCode(locations.retireLevels(w.db, { ids: [], reason: "Ménage" }, admin), "INVALID_INPUT");
  });

  it("generating the same rack again does not silently skip retired addresses: it reports them", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 3 });
    await locations.retireLevels(w.db, { ids: w.levels.map((l) => l.id), reason: "Erreur de saisie" }, admin);
    const again = await locations.generateRacks(w.db, {
      siteId: w.site.id,
      sector: "A",
      rowFrom: 1,
      rowTo: 1,
      racksPerRow: 2,
      levelsPerRack: 3,
      capacityPerLevel: 5,
    });
    // Rack 2 is new; rack 1's three addresses are retired for good, and the answer says so.
    expect(again.created).toBe(1 + 3);
    expect(again.retiredSkipped).toBe(3);
  });
});
