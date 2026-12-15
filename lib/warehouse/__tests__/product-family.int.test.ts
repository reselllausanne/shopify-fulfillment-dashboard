import { afterAll, describe, expect, it } from "vitest";
import * as items from "../items";
import * as locations from "../locations";
import * as putaway from "../putaway";
import * as units from "../units";
import { HAS_DB, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("W-54: racks dedicated to a product family", () => {
  const proposed = async (w: Awaited<ReturnType<typeof makeWorld>>, unitId: string) =>
    (await w.db.$queryRaw<{ id: string | null }[]>`SELECT "proposedLocationId" AS "id" FROM "WarehousePutawayTask" WHERE "unitId" = ${unitId} AND "status" IN ('PENDING','RESERVED')`)[0]?.id ?? null;

  it("proposes Pokémon only on its level, nothing else there, and never overflows", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 1 });
    const [first, second] = w.levels;
    await locations.setLevelsFamily(w.db, { ids: [first.id], productFamily: "POKEMON" });
    const batch = await makeReceivingBatch(w);
    const shoe = await receiveOne(w, batch.id, (await makeItem(w.db)).id);
    const poke = (await makeItem(w.db, { brand: "Pokémon", name: "Booster Display", sizeLabel: "One Size" })).id;
    const a = await receiveOne(w, batch.id, poke);
    const b = await receiveOne(w, batch.id, poke);
    await putaway.proposeDestinations(w.db, { siteId: w.site.id }, w.ctx);
    expect(await proposed(w, shoe.unit.id)).toBe(second.id);
    const placed = [await proposed(w, a.unit.id), await proposed(w, b.unit.id)];
    expect(placed.filter((x) => x === first.id)).toHaveLength(1);
    expect(placed.filter((x) => x === null)).toHaveLength(1);
  });

  it("refuses a manual placement on the wrong rack", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    await locations.setLevelsFamily(w.db, { ids: [w.levels[0].id], productFamily: "POKEMON" });
    const batch = await makeReceivingBatch(w);
    const shoe = await receiveOne(w, batch.id, (await makeItem(w.db)).id);
    await expectCode(putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: shoe.unit.id, locationId: w.levels[0].id, acceptMismatch: true }, w.ctx), "FAMILY_MISMATCH");
    await expectCode(putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: shoe.unit.id, toLocationId: w.levels[0].id }, w.ctx), "FAMILY_MISMATCH");
  });

  it("without a dedicated rack nothing changes; dedicating or correcting releases wrong reservations", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    const poke = (await makeItem(w.db, { brand: "Pokémon", name: "Booster", sizeLabel: "One Size" })).id;
    const a = await receiveOne(w, batch.id, poke);
    await putaway.proposeDestinations(w.db, { siteId: w.site.id }, w.ctx);
    expect(await proposed(w, a.unit.id)).toBe(w.levels[0].id);
    const r = await locations.setLevelsFamily(w.db, { ids: [w.levels[1].id], productFamily: "POKEMON" });
    expect(r.releasedReservations).toBe(1);
    await putaway.proposeDestinations(w.db, { siteId: w.site.id }, w.ctx);
    expect(await proposed(w, a.unit.id)).toBe(w.levels[1].id);
    await items.setItemFamily(w.db, poke, "SHOES");
    expect(await proposed(w, a.unit.id)).toBeNull();
    expect((await units.getUnitSummary(w.db, a.unit.id)).productFamily).toBe("SHOES");
    expect((await locations.getLocation(w.db, w.levels[1].id)).reservedCount).toBe(0);
  });
});
