import { describe, expect, it, afterAll } from "vitest";
import * as batches from "../batches";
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

/** A size only learnt from counts (no person gave it): what production levels looked like before 2026-12-24. */
const unsized = (id: string, capacity: number | null) =>
  testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = ${capacity}, "capacityConfirmed" = false WHERE "id" = ${id}`;

d("rule of 2026-12-24 — a count is not « full », a shoe level is as big as its row", () => {
  it("closing a count neither marks the level full nor caps it at what was counted", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 20 });
    const [l1] = w.levels.map((l) => l.id);
    const batch = await batches.createBatch(
      w.db,
      { siteId: w.site.id, kind: "STOCK_TAKE", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, title: "Comptage" },
      w.ctx
    );
    const { session } = await batches.openCountSession(w.db, { batchId: batch.id, locationId: l1 }, w.ctx);
    for (let i = 0; i < 3; i += 1) await batches.stockTakeCreateUnit(w.db, { opKey: op("st"), sessionId: session.id, itemId: (await makeItem(w.db)).id }, w.ctx);
    await batches.closeCountSession(w.db, { sessionId: session.id }, w.ctx);
    const level = await lvl(w, l1);
    expect(level).toMatchObject({ manuallyFull: false, occupiedCount: 3, capacity: 20, freeCount: 17 });
    const next = await waiting(w);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l1);
  });

  it("a shoe level sized only by counts takes the size of the biggest level of its row", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 5 });
    const [l1, l2, l3] = w.levels.map((l) => l.id);
    // The neighbours really held 22 and 15 pairs (marked full here so they take nothing themselves).
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = 22, "capacityConfirmed" = false, "manuallyFull" = true WHERE "id" = ${l2}`;
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = 15, "capacityConfirmed" = false, "manuallyFull" = true WHERE "id" = ${l3}`;
    await unsized(l1, 1);
    for (let i = 0; i < 6; i += 1) await stored(w, l1);
    await unsized(l1, 6);
    const level = await lvl(w, l1);
    expect(level).toMatchObject({ storedCapacity: 6, capacity: 22, capacityConfirmed: false, freeCount: 16 });
    const next = await waiting(w);
    // l1 is first in the walk and holds pairs: it is proposed although its count said 6.
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l1);
    // Putting the pair there needs no « confirm anyway ».
    const done = await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: next.unitId, locationId: l1 }, w.ctx);
    expect(done.result).toBe("MOVED");
  });

  it("« Libérer » gives the row size back, not one single place", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 18 });
    const [l1] = w.levels.map((l) => l.id);
    for (let i = 0; i < 3; i += 1) await stored(w, l1);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    expect(await lvl(w, l1)).toMatchObject({ capacity: 3, capacityConfirmed: true, freeCount: 0 });
    await putaway.setLevelFull(w.db, { opKey: op("free"), locationIds: [l1], full: false }, w.ctx);
    expect(await lvl(w, l1)).toMatchObject({ manuallyFull: false, capacityConfirmed: false, capacity: 18, freeCount: 15 });
  });

  it("« Pas de place » / « Plein » is a size given by a person: after a sale exactly one place, never the row size", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    const a = await stored(w, l1);
    await stored(w, l1);
    await stored(w, l1);
    await unsized(l1, 3);
    await unsized(l2, 12);
    expect((await lvl(w, l1)).freeCount).toBe(9);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l1], full: true }, w.ctx);
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: a.unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect(await lvl(w, l1)).toMatchObject({ manuallyFull: false, capacityConfirmed: true, capacity: 3, occupiedCount: 2, freeCount: 1 });
  });

  it("rule of 2026-12-26: the first pair out of a full level fixes its size at what it held, even a wrong old number", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1] = w.levels.map((l) => l.id);
    const pairs = [];
    for (let i = 0; i < 4; i += 1) pairs.push(await stored(w, l1));
    // A level marked full before 24.12: old number 2, never confirmed, 4 pairs on it.
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = 2, "capacityConfirmed" = false, "manuallyFull" = true WHERE "id" = ${l1}`;
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: pairs[0].unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect(await lvl(w, l1)).toMatchObject({ manuallyFull: false, capacityConfirmed: true, storedCapacity: 4, occupiedCount: 3, freeCount: 1 });
    // A second sale opens a second place; a pair put back fills one.
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: pairs[1].unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect(await lvl(w, l1)).toMatchObject({ storedCapacity: 4, freeCount: 2 });
    await stored(w, l1);
    expect(await lvl(w, l1)).toMatchObject({ storedCapacity: 4, freeCount: 1 });
  });

  it("the hole a sold pair left is filled before the room a level is only estimated to have", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    await stored(w, l1);
    const sold = await stored(w, l2);
    await stored(w, l2);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l2], full: true }, w.ctx);
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: sold.unitId, outReason: "SOLD", reason: "Vendu Galaxus" }, admin);
    // l1 comes first in the walk and has estimated room (row size 2 > 1 pair), l2 has the known hole.
    await unsized(l1, 1);
    expect((await lvl(w, l1)).freeCount).toBe(1);
    const next = await waiting(w);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l2);
  });

  it("a level that never got a number is not guessed: open until « Plein »; pulls levels keep their own number", async () => {
    const w = await makeWorld({ rows: 2, levelsPerRack: 1, capacity: 3 });
    const byRow = new Map(w.levels.map((l) => [l.rowNo, l.id]));
    const r1 = byRow.get(1) as string;
    const r2 = byRow.get(2) as string;
    await unsized(r2, null);
    expect(await lvl(w, r2)).toMatchObject({ storedCapacity: null, capacity: null, freeCount: null });
    // Row 1 holds its 3 pairs: the next pair goes to the new row (a NULL size used to mean « never proposed »).
    for (let i = 0; i < 3; i += 1) await stored(w, r1);
    const next = await waiting(w);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(r2);

    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "productFamily" = 'APPAREL', "capacity" = 2, "capacityConfirmed" = false WHERE "id" = ${r1}`;
    expect((await lvl(w, r1)).capacity).toBe(2);
  });

  it("a new rack (2026-12-30): filled until « Plein », then a sale opens exactly one place, filled first", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 2 });
    const [old] = w.levels.map((l) => l.id);
    await stored(w, old);
    await stored(w, old);
    // The rack is created without any number of pairs.
    const made = await locations.generateRacks(w.db, { siteId: w.site.id, sector: "B", rowFrom: 1, rowTo: 1, racksPerRow: 1, levelsPerRack: 2 });
    expect(made.levelCodes).toHaveLength(2);
    const fresh = (await locations.listLocations(w.db, { siteId: w.site.id, kinds: ["LEVEL"], limit: 200 })).items
      .filter((l) => l.sector === "B")
      .sort((a, b) => (a.levelNo ?? 0) - (b.levelNo ?? 0));
    expect(fresh[0]).toMatchObject({ storedCapacity: null, capacity: null, capacityConfirmed: false, freeCount: null });
    const [n1, n2] = fresh.map((l) => l.id);
    const put = async (levelId: string) => {
      const p = await waiting(w);
      expect(await proposedFor(w, p.batchId, p.unitId)).toBe(levelId);
      await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: p.unitId, locationId: levelId }, w.ctx);
      return p;
    };
    // Every pair is sent to the first new level, however many it already holds.
    const first = await put(n1);
    for (let i = 0; i < 3; i += 1) await put(n1);
    // « Plein » at the shelf: 4 pairs, that is its size. The next pair goes to the next level.
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [n1], full: true }, w.ctx);
    expect(await lvl(w, n1)).toMatchObject({ capacity: 4, capacityConfirmed: true, freeCount: 0 });
    await put(n2);
    // A sale takes one pair off the full level: one place, taken before the level that is still open.
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: first.unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect(await lvl(w, n1)).toMatchObject({ manuallyFull: false, capacity: 4, occupiedCount: 3, freeCount: 1 });
    await put(n1);
    await put(n2);
  });
});

d("« Il reste N places ici » — the size said at the shelf (2026-12-30)", () => {
  it("gives the level its real size: exactly N places, sure ones, proposed before any estimated room", async () => {
    const w = await makeWorld({ levelsPerRack: 3, capacity: 20 });
    const [l1, l2, l3] = w.levels.map((l) => l.id);
    // l1 comes first in the walk but only has estimated room; l2 was counted at 4 and marked full; l3 is full too.
    for (let i = 0; i < 2; i += 1) await stored(w, l1);
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = 2, "capacityConfirmed" = false WHERE "id" = ${l1}`;
    for (let i = 0; i < 4; i += 1) await stored(w, l2);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l2], full: true }, w.ctx);
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "manuallyFull" = true WHERE "id" = ${l3}`;
    expect(await lvl(w, l2)).toMatchObject({ manuallyFull: true, capacity: 4, freeCount: 0 });

    const said = await putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: l2, free: 2 }, w.ctx);
    expect(said).toMatchObject({ occupiedCount: 4, capacity: 6, free: 2 });
    expect(await lvl(w, l2)).toMatchObject({ manuallyFull: false, capacityConfirmed: true, capacity: 6, storedCapacity: 6, freeCount: 2 });

    // The two places a person saw are taken before the room l1 is only estimated to have; the third pair goes to l1.
    const a = await waiting(w);
    const b = await waiting(w);
    const c = await waiting(w);
    expect(await proposedFor(w, a.batchId, a.unitId)).toBe(l2);
    expect(await proposedFor(w, b.batchId, b.unitId)).toBe(l2);
    expect(await proposedFor(w, c.batchId, c.unitId)).toBe(l1);
    // Said again while two pairs hold a place there: their places are kept, the level is not overbooked.
    await putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: l2, free: 1 }, w.ctx);
    expect(await lvl(w, l2)).toMatchObject({ capacity: 7, reservedCount: 2, freeCount: 1 });
  });

  it("0 is « Plein »: reserved places go back to the queue, and the first pair out opens exactly one", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 10 });
    const [l1, l2] = w.levels.map((l) => l.id);
    const a = await stored(w, l1);
    const next = await waiting(w);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l1);
    const said = await putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: l1, free: 0 }, w.ctx);
    expect(said).toMatchObject({ free: 0, releasedReservations: 1 });
    expect(await lvl(w, l1)).toMatchObject({ manuallyFull: true, capacity: 1, capacityConfirmed: true, reservedCount: 0 });
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l2);
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: a.unitId, outReason: "SOLD", reason: "Vendu" }, admin);
    expect(await lvl(w, l1)).toMatchObject({ manuallyFull: false, capacity: 1, freeCount: 1 });
  });

  it("refuses a number that is not one, and anything but a rack level", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    await expectCode(putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: w.levels[0].id, free: -1 }, w.ctx), "INVALID_INPUT");
    await expectCode(putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: w.levels[0].id, free: 2.5 }, w.ctx), "INVALID_INPUT");
    await expectCode(putaway.setLevelRoom(w.db, { opKey: op("room"), locationId: w.cart.id, free: 3 }, w.ctx), "WRONG_CODE_TYPE");
  });

  it("the waiting counter reads the same room as the proposals (estimated room counts, a level without size is open)", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 12 });
    const [l1, l2] = w.levels.map((l) => l.id);
    // l1 was only counted (3 pairs, size 3): its room is estimated from l2, the biggest of the row.
    for (let i = 0; i < 3; i += 1) await stored(w, l1);
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "capacity" = 3, "capacityConfirmed" = false WHERE "id" = ${l1}`;
    await testDb().$executeRaw`UPDATE "WarehouseLocation" SET "manuallyFull" = true WHERE "id" = ${l2}`;
    const next = await waiting(w);
    const backlog = await (await import("../boxRules")).getPutawayBacklog(w.db, w.site.id);
    expect(backlog.noRoomTotal).toBe(0);
    expect(await proposedFor(w, next.batchId, next.unitId)).toBe(l1);
  });
});

d("« Remplir un niveau » — pairs already labelled and on the shelf", () => {
  it("a waiting pair scanned onto a level is recorded there, even full or not the proposal; its task closes", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [l1, l2] = w.levels.map((l) => l.id);
    await stored(w, l2);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [l2], full: true }, w.ctx);
    const p = await waiting(w);
    expect(await proposedFor(w, p.batchId, p.unitId)).toBe(l1);
    const body = { toLocationId: l2, reason: "Rangée en l2 (remplir un niveau)", acceptProfileMismatch: true, acceptManualFull: true };
    const r = await putaway.relocateUnit(w.db, { opKey: op("fil"), unitId: p.unitId, ...body }, w.ctx);
    expect(r.result).toBe("MOVED");
    expect((await units.getUnitSummary(w.db, p.unitId)).currentLocationId).toBe(l2);
    const q = await putaway.listPutawayQueue(w.db, { siteId: w.site.id, batchId: p.batchId });
    expect(q.tasks.find((t) => t.unit.id === p.unitId)).toBeUndefined();
    expect((await lvl(w, l1)).reservedCount).toBe(0);
    // Scanned again: already there, nothing moves.
    const again = await putaway.relocateUnit(w.db, { opKey: op("fil"), unitId: p.unitId, ...body }, w.ctx);
    expect(again.result).toBe("ALREADY_THERE");
  });
});
