import { describe, expect, it, afterAll } from "vitest";
import * as locations from "../locations";
import * as putaway from "../putaway";
import * as transfers from "../transfers";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, testDb, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

/** One pair receives on the cart and is put away on `levelId` (explicit scan, no proposal needed). */
async function stored(w: World, levelId: string, itemId?: string) {
  const item = itemId ? { id: itemId } : await makeItem(w.db);
  const batch = await makeReceivingBatch(w);
  const r = await receiveOne(w, batch.id, item.id);
  await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: r.unit.id, locationId: levelId, acceptMismatch: true }, w.ctx);
  return { unitId: r.unit.id, itemId: item.id, batchId: batch.id };
}

async function waiting(w: World, itemId?: string) {
  const item = itemId ? { id: itemId } : await makeItem(w.db);
  const batch = await makeReceivingBatch(w);
  const r = await receiveOne(w, batch.id, item.id);
  return { unitId: r.unit.id, batchId: batch.id };
}

async function proposedFor(w: World, batchId: string, unitId: string) {
  await putaway.proposeDestinations(w.db, { siteId: w.site.id, batchId }, w.ctx);
  const q = await putaway.listPutawayQueue(w.db, { siteId: w.site.id, batchId });
  return q.tasks.find((t) => t.unit.id === unitId)?.proposedLocationId ?? null;
}

const lvl = (w: World, id: string) => locations.getLocation(w.db, id);
const movementChanges = async (unitId: string, type: string) =>
  (await testDb().$queryRaw<{ changes: any }[]>`SELECT "changes" FROM "WarehouseMovement" WHERE "unitId" = ${unitId} AND "type" = ${type} ORDER BY "unitVersion" DESC LIMIT 1`)[0]?.changes;

d("W-49 — occupancy frees room (Q1)", () => {
  it("a sold pair frees its place: the next putaway proposal includes the level again", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 1 });
    const only = w.levels[0].id;
    const a = await stored(w, only);
    const next = await waiting(w);
    // Level holds 1/1: nothing can be proposed.
    expect(await proposedFor(w, next.batchId, next.unitId)).toBeNull();
    expect((await lvl(w, only)).freeCount).toBe(0);

    await units.markUnitOut(w.db, { opKey: op("out"), unitId: a.unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect((await lvl(w, only)).occupiedCount).toBe(0);
    expect((await lvl(w, only)).freeCount).toBe(1);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(only);
  });

  it("every exit path decrements: out, missing, moved, quarantine, transfer", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 10 });
    const only = w.levels[0].id;
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await stored(w, only)).unitId);
    expect((await lvl(w, only)).occupiedCount).toBe(5);

    await units.markUnitOut(w.db, { opKey: op("out"), unitId: ids[0], outReason: "SOLD", reason: "Vendu" }, admin);
    expect((await lvl(w, only)).occupiedCount).toBe(4);
    await units.markUnitMissing(w.db, { opKey: op("mis"), unitId: ids[1], reason: "Introuvable au picking" }, w.ctx);
    expect((await lvl(w, only)).occupiedCount).toBe(3);
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: ids[2], toLocationId: w.cart.id, reason: "Retour chariot" }, w.ctx);
    expect((await lvl(w, only)).occupiedCount).toBe(2);
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: ids[3], toLocationId: w.quarantine.id, reason: "Boîte abîmée" }, w.ctx);
    expect((await lvl(w, only)).occupiedCount).toBe(1);

    const other = await makeWorld({ levelsPerRack: 1 });
    const tr = await transfers.createTransfer(w.db, { fromSiteId: w.site.id, toSiteId: other.site.id });
    await transfers.shipTransferUnit(w.db, { opKey: op("trf"), transferId: tr.id, unitId: ids[4] }, w.ctx);
    expect((await lvl(w, only)).occupiedCount).toBe(0);
    const bad = await testDb().$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseLocation" WHERE "siteId" = ${w.site.id} AND ("occupiedCount" < 0 OR "reservedCount" < 0)`;
    expect(bad[0].n).toBe(0);
    // Counters match reality.
    const drift = await locations.reconcileLocationCounters(w.db, { siteId: w.site.id, fix: false });
    expect(drift.drifts).toHaveLength(0);
  });
});

d("W-49 — level marked full by hand", () => {
  it("a full level is never proposed, pairs inside stay, mark visible in the list", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    const inside = await stored(w, l1);
    const marked = await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true, reason: "Boîtes trop grandes" }, w.ctx);
    expect(marked.manuallyFull).toBe(true);
    const level = await lvl(w, l1);
    expect(level).toMatchObject({ manuallyFull: true, status: "ACTIVE", fullReason: "Boîtes trop grandes", occupiedCount: 1 });
    expect(level.fullSetAt).toBeTruthy();
    expect((await units.getUnitSummary(w.db, inside.unitId)).currentLocationId).toBe(l1);

    const next = await waiting(w, inside.itemId);
    // Same variant would normally go first to l1: it is skipped.
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l2);
  });

  it("explicit confirmation is needed to put a pair on a full level; the mark stays", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const l1 = w.levels[0].id;
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    const p = await waiting(w);
    const refused = await expectCode(putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: p.unitId, locationId: l1 }, w.ctx), "LEVEL_FULL");
    expect(refused.details).toMatchObject({ confirm: "acceptManualFull", manual: true });
    expect((await units.getUnitSummary(w.db, p.unitId)).currentLocationId).toBe(w.cart.id);
    const ok = await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: p.unitId, locationId: l1, acceptManualFull: true }, w.ctx);
    expect(ok.result).toBe("MOVED");
    expect((await lvl(w, l1)).manuallyFull).toBe(true);
  });

  it("auto-release: a pair leaving (sold) clears the mark and the level is proposed again; trail on the movement", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const l1 = w.levels[0].id;
    const a = await stored(w, l1);
    await stored(w, l1);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    const next = await waiting(w);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBeNull();

    await units.markUnitOut(w.db, { opKey: op("out"), unitId: a.unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    const level = await lvl(w, l1);
    expect(level).toMatchObject({ manuallyFull: false, fullSetAt: null, fullReason: null, occupiedCount: 1 });
    expect((await movementChanges(a.unitId, "OUT")).levelFullReleased).toEqual([w.levels[0].code]);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l1);
  });

  it("a pair moved to another level frees a place; a pair declared missing does not (it was never taken off)", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    const a = await stored(w, l1);
    const b = await stored(w, l1);
    await stored(w, l1);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    await units.markUnitMissing(w.db, { opKey: op("mis"), unitId: a.unitId, reason: "Introuvable" }, w.ctx);
    const afterMissing = await lvl(w, l1);
    expect(afterMissing.manuallyFull).toBe(true);
    expect(afterMissing.occupiedCount).toBe(2);
    expect(afterMissing.capacity).toBe(2);
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: b.unitId, toLocationId: l2, reason: "Réorganisation" }, w.ctx);
    const afterMove = await lvl(w, l1);
    expect(afterMove.manuallyFull).toBe(false);
    expect(afterMove.capacity! - afterMove.occupiedCount - afterMove.reservedCount).toBe(1);
  });

  it("an exit « autre » (correction from the office) keeps the level full; a real exit frees one place", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const [l1] = w.levels.map((l) => l.id);
    const a = await stored(w, l1);
    const b = await stored(w, l1);
    await stored(w, l1);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: a.unitId, outReason: "OTHER", reason: "Comptée deux fois" } as any, admin);
    expect((await lvl(w, l1)).manuallyFull).toBe(true);
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: b.unitId, outReason: "WITHDRAWN", reason: "Reprise par le déposant" } as any, admin);
    const after = await lvl(w, l1);
    expect(after.manuallyFull).toBe(false);
    expect(after.capacity! - after.occupiedCount - after.reservedCount).toBe(1);
  });

  it("manual release ('Libérer') clears the mark; marking is idempotent and bulk", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const ids = w.levels.map((l) => l.id);
    const key = op("full");
    const r1 = await putaway.setLevelFull(w.db, { opKey: key, locationIds: ids, full: true, reason: "Rack plein" }, w.ctx);
    const r2 = await putaway.setLevelFull(w.db, { opKey: key, locationIds: ids, full: true, reason: "Rack plein" }, w.ctx);
    expect(r1.locationCodes).toHaveLength(3);
    expect(r2.replayed).toBe(true);
    for (const id of ids) expect((await lvl(w, id)).manuallyFull).toBe(true);
    await putaway.setLevelFull(w.db, { opKey: op("free"), locationIds: [ids[0]], full: false }, w.ctx);
    expect((await lvl(w, ids[0])).manuallyFull).toBe(false);
    expect((await lvl(w, ids[1])).manuallyFull).toBe(true);
  });

  it("marking full gives the reserved places back (counters never negative)", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const a = await waiting(w);
    const first = await proposedFor(w, a.batchId, a.unitId);
    expect((await lvl(w, first as string)).reservedCount).toBe(1);
    const res = await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [first as string], full: true }, w.ctx);
    expect(res.releasedReservations).toBe(1);
    expect((await lvl(w, first as string)).reservedCount).toBe(0);
    expect(await proposedFor(w, a.batchId, a.unitId)).not.toBe(first);
  });
});

d("W-49 — « Pas de place ici »", () => {
  it("marks the proposed level full and proposes the next one, idempotent on replay", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const p = await waiting(w);
    const first = (await proposedFor(w, p.batchId, p.unitId)) as string;
    const key = op("nor");
    const r = await putaway.noRoomHere(w.db, { opKey: key, unitId: p.unitId }, w.ctx);
    expect(r.noSlot).toBe(false);
    expect(r.proposedLocationId).toBeTruthy();
    expect(r.proposedLocationId).not.toBe(first);
    expect((await lvl(w, first)).manuallyFull).toBe(true);
    expect((await lvl(w, first)).reservedCount).toBe(0);
    expect((await lvl(w, r.proposedLocationId as string)).reservedCount).toBe(1);

    const replay = await putaway.noRoomHere(w.db, { opKey: key, unitId: p.unitId }, w.ctx);
    expect(replay.replayed).toBe(true);
    expect(replay.proposedLocationId).toBe(r.proposedLocationId);
    // Nothing marked or reserved twice.
    expect((await lvl(w, r.proposedLocationId as string)).reservedCount).toBe(1);
    const fullCount = (await testDb().$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseLocation" WHERE "siteId" = ${w.site.id} AND "manuallyFull"`)[0].n;
    expect(fullCount).toBe(1);

    // The pair can be put away on the new proposal.
    const done = await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: p.unitId, locationId: r.proposedLocationId as string }, w.ctx);
    expect(done.result).toBe("MOVED");
  });

  it("no other level: answers noSlot, pair stays pending", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const p = await waiting(w);
    await proposedFor(w, p.batchId, p.unitId);
    const r = await putaway.noRoomHere(w.db, { opKey: op("nor"), unitId: p.unitId }, w.ctx);
    expect(r.noSlot).toBe(true);
    expect(r.proposedLocationId).toBeNull();
    expect((await units.getUnitSummary(w.db, p.unitId)).currentLocationId).toBe(w.cart.id);
  });

  it("a big box is proposed the first free level (W-53: the format never decides the place)", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const [std, large, any] = w.levels.map((l) => l.id);
    await locations.updateLocation(w.db, large, { sizeProfile: "LARGE" });
    await locations.updateLocation(w.db, any, { sizeProfile: "ANY" });
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await (await import("../batches")).receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW", boxProfile: "LARGE" }, w.ctx);
    const first = await proposedFor(w, batch.id, r.unit.id);
    expect(first).toBe(std);
    const nor = await putaway.noRoomHere(w.db, { opKey: op("nor"), unitId: r.unit.id }, w.ctx);
    expect(nor.proposedLocationId).toBe(large);
    expect(nor.proposedLocationId).not.toBe(std);
  });
});

d("W-49 — bulk capacity", () => {
  it("sets the capacity of several levels at once", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 18 });
    const ids = w.levels.map((l) => l.id);
    const r = await locations.setLevelsCapacity(w.db, { ids, capacity: 12 });
    expect(r.updated).toBe(3);
    for (const id of ids) expect((await lvl(w, id)).capacity).toBe(12);
    await expectCode(locations.setLevelsCapacity(w.db, { ids, capacity: -1 }), "INVALID_INPUT");
  });
});

d("putaway — identical pieces and the same model end up together", () => {
  it("a twin still waiting on the table pulls the next identical piece to its reserved level", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    const bag = await makeItem(w.db, { name: "Sprayground Drip Check Shark Backpack", styleCode: "910B6020NSZ", sizeLabel: "Unique" });
    const first = await waiting(w, bag.id);
    expect(await proposedFor(w, first.batchId, first.unitId)).toBe(l1);
    // Another pair lands on l2: l2 now holds pairs, the empty-level rule alone would send the next bag there.
    await stored(w, l2);
    const second = await waiting(w, bag.id);
    expect(await proposedFor(w, second.batchId, second.unitId)).toBe(l1);
  });

  it("the same model in another size goes where that model already stands, when there is room", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const [, l2, l3] = w.levels.map((l) => l.id);
    const size42 = await makeItem(w.db, { name: "Nike A'One", styleCode: "FZ8605-101", sizeLabel: "EU 42" });
    const size39 = await makeItem(w.db, { name: "Nike A'One", styleCode: "FZ8605-101", sizeLabel: "EU 39" });
    await stored(w, l2);
    await stored(w, l3, size42.id);
    const p = await waiting(w, size39.id);
    expect(await proposedFor(w, p.batchId, p.unitId)).toBe(l3);
  });
});
