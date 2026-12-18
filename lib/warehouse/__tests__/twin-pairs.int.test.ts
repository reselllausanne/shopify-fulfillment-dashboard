import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import * as putaway from "../putaway";
import * as sales from "../sales";
import * as units from "../units";
import { HAS_DB, closeTestDb, count, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);

/** A fresh order line for each test (the database is shared by the runs). */
const newLine = () => {
  const ref = randomUUID().slice(0, 8);
  return { channel: "shopify", orderRef: `#${ref}`, lineRef: `line-${ref}` };
};

/** One pair received under the given owner, controlled and put away. */
async function shelved(w: World, itemId: string, own: boolean, level = 0) {
  const batch = await makeReceivingBatch(w, own ? { flow: "OWN_STOCK", ownerKind: "OWN", ownerPartnerId: null } : {});
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[level].id, reason: "Rangement test" }, w.ctx);
  return unit;
}

const active = (w: World, unitId: string) => count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, unitId);

d("identical pairs — any of them leaves in place of the reserved one", () => {
  afterAll(closeTestDb);

  it("our own pairs of one article are interchangeable; another article or another owner is not", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const other = await makeItem(w.db);
    const a = await shelved(w, item.id, true, 0);
    const b = await shelved(w, item.id, true, 1);
    const c = await shelved(w, other.id, true, 0);
    const p = await shelved(w, item.id, false, 0);
    expect(await sales.pairsInterchangeable(w.db, a.id, b.id)).toBe(true);
    expect(await sales.pairsInterchangeable(w.db, a.id, c.id)).toBe(false);
    expect(await sales.pairsInterchangeable(w.db, a.id, p.id)).toBe(false);
  });

  it("a depositor's pairs swap only at the same price (no price entered: never)", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, false, 0);
    const b = await shelved(w, item.id, false, 1);
    expect(await sales.pairsInterchangeable(w.db, a.id, b.id)).toBe(false);
  });

  it("the reservation moves to the pair in hand in one gesture: the old pair is free again, on its shelf", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, true, 0);
    const b = await shelved(w, item.id, true, 1);
    const LINE = newLine();
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: a.id, ...LINE, allowStorageOnly: true }, w.ctx);
    const key = op("sw");
    const s = await sales.swapReservationForLine(w.db, { opKey: key, unitId: b.id, ...LINE, allowStorageOnly: true, fromAllocationId: r.allocationId }, w.ctx);
    expect(s.releasedAllocationId).toBe(r.allocationId);
    expect(await active(w, a.id)).toBe(0);
    expect(await active(w, b.id)).toBe(1);
    expect((await units.getUnitSummary(w.db, a.id)).currentLocationId).toBe(w.levels[0].id);
    // Replayed: same answer, nothing more.
    const again = await sales.swapReservationForLine(w.db, { opKey: key, unitId: b.id, ...LINE, allowStorageOnly: true, fromAllocationId: r.allocationId }, w.ctx);
    expect(again.allocationId).toBe(s.allocationId);
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "lineRef" = $1 AND "status" = 'ACTIVE'`, LINE.lineRef)).toBe(1);
  });

  it("refuses a pair that is not identical, and leaves the reservation where it was", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, true, 0);
    const p = await shelved(w, item.id, false, 1);
    const LINE = newLine();
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: a.id, ...LINE, allowStorageOnly: true }, w.ctx);
    await expectCode(sales.swapReservationForLine(w.db, { opKey: op("sw"), unitId: p.id, ...LINE, allowStorageOnly: true, fromAllocationId: r.allocationId }, w.ctx), "CONFLICT");
    expect(await active(w, a.id)).toBe(1);
    expect(await active(w, p.id)).toBe(0);
  });

  it("refuses a pair reserved for another order, and rolls back the release", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, true, 0);
    const b = await shelved(w, item.id, true, 1);
    const LINE = newLine();
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: a.id, ...LINE, allowStorageOnly: true }, w.ctx);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: b.id, ...newLine(), allowStorageOnly: true }, w.ctx);
    await expectCode(sales.swapReservationForLine(w.db, { opKey: op("sw"), unitId: b.id, ...LINE, allowStorageOnly: true, fromAllocationId: r.allocationId }, w.ctx), "ALREADY_ALLOCATED");
    expect(await active(w, a.id)).toBe(1);
  });
});
