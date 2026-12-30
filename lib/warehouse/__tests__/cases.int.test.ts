import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as cases from "../cases";
import { findPutawayIssues, healSite } from "../heal";
import * as locations from "../locations";
import * as putaway from "../putaway";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, count, expectCode, makeBoxWorld, makeItem, makeWorld, op, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

const occupied = async (w: World, id: string) =>
  (await w.db.$queryRawUnsafe<{ n: number }[]>(`SELECT "occupiedCount" AS n FROM "WarehouseLocation" WHERE "id" = $1`, id))[0].n;
const inBox = async (w: World, code: string) => (await cases.getCaseDetail(w.db, code)).inBox;
const noDrift = async (w: World) => expect((await locations.reconcileLocationCounters(w.db, { siteId: w.site.id })).drifts).toEqual([]);

d("boxes of identical pieces (« Boîtes »)", () => {
  it("a box is created on its shelf with 12 pieces: one place, one label, the scan says 12; one taken out leaves 11", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[0];
    const before = await occupied(w, level.id);

    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 12 }, w.ctx);
    expect(created.case.inBox).toBe(12);
    expect(created.case.locationShortCode).toBe(level.shortCode);
    expect(created.print.status).toBe("QUEUED");
    expect(created.taskId).toBeNull();
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect(await count(w.db, `"WarehousePrintJob" WHERE "objectType" = 'CASE' AND "objectId" = $1 AND "labelCode" = $2`, created.case.id, created.case.code)).toBe(1);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "ownerKind" = 'OWN' AND "qcState" = 'PASSED' AND "currentLocationId" = $2`, created.case.id, level.id)).toBe(12);

    const scan = await units.resolveScan(w.db, created.case.code);
    if (scan.kind !== "UNIT") throw new Error(`scan ${scan.kind}`);
    expect(scan.via).toBe("CASE");
    expect(scan.case?.present).toBe(12);
    expect(scan.unit.caseQty).toBe(12);

    const taken = await cases.removeFromCase(w.db, { opKey: op("rm"), code: created.case.code, quantity: 1, outReason: "SOLD", reason: "Vendue au comptoir" }, w.ctx);
    expect(taken.case.inBox).toBe(11);
    expect(await count(w.db, `"WarehouseUnit" WHERE "id" = $1 AND "presence" = 'OUT' AND "outReason" = 'SOLD'`, taken.unitIds[0])).toBe(1);
    expect(await occupied(w, level.id)).toBe(before + 1);

    const detail = await cases.getCaseDetail(w.db, created.case.code);
    expect(detail).toMatchObject({ inBox: 11, free: 11, reserved: 0, elsewhere: 0, out: 1, status: "ACTIVE", ownerKind: "OWN" });
    expect(detail.gtins).toContain(item.gtin);
    expect(detail.history.map((h) => h.type)).toEqual(expect.arrayContaining(["CREATE", "PRINT", "REMOVE"]));
    expect(detail.history.find((h) => h.type === "REMOVE")).toMatchObject({ delta: -1, quantityAfter: 11, reason: "Vendue au comptoir" });

    await expectCode(cases.removeFromCase(w.db, { opKey: op("rm"), code: created.case.code, quantity: 12, outReason: "WITHDRAWN", reason: "Trop" }, w.ctx), "UNIT_STATE_CONFLICT");
    expect(await inBox(w, created.case.code)).toBe(11);
    await noDrift(w);

    // Replaying the same gesture changes nothing.
    const key = op("rm");
    await cases.removeFromCase(w.db, { opKey: key, code: created.case.code, quantity: 2, outReason: "DISPOSED", reason: "Abîmées" }, w.ctx);
    const again = await cases.removeFromCase(w.db, { opKey: key, code: created.case.code, quantity: 2, outReason: "DISPOSED", reason: "Abîmées" }, w.ctx);
    expect(again.replayed).toBe(true);
    expect(await inBox(w, created.case.code)).toBe(9);
  });

  it("an empty box keeps its place and is still scanned; restocking it fills it without a new label", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[1];
    const before = await occupied(w, level.id);
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 0, print: false }, w.ctx);
    expect(created.case.inBox).toBe(0);
    expect(await occupied(w, level.id)).toBe(before + 1);

    const empty = await units.resolveScan(w.db, created.case.code);
    expect(empty.kind).toBe("CASE");
    if (empty.kind !== "CASE") throw new Error("scan");
    expect(empty.case).toMatchObject({ code: created.case.code, present: 0, status: "ACTIVE", locationId: level.id });

    const filled = await cases.addToCase(w.db, { opKey: op("add"), code: created.case.code.toLowerCase(), quantity: 12 }, w.ctx);
    expect(filled).toMatchObject({ added: 12, case: { inBox: 12 } });
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect(await count(w.db, `"WarehousePrintJob" WHERE "objectId" = $1`, created.case.id)).toBe(0);
    expect(await count(w.db, `"WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId" WHERE u."caseId" = $1`, created.case.id)).toBe(0);
    await noDrift(w);
  });

  it("restocked pieces carry the price of the box's pieces", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.levels[0].id, quantity: 2, print: false }, w.ctx);
    const first = (await w.db.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "WarehouseUnit" WHERE "caseId" = $1 LIMIT 1`, created.case.id))[0].id;
    await w.db.$executeRawUnsafe(
      `INSERT INTO "WarehouseUnitPrice" ("id", "unitId", "itemId", "currency", "publicPrice", "source", "status", "validatedAt") VALUES (gen_random_uuid()::text, $1, $2, 'CHF', 49.90, 'MANUAL', 'VALIDATED', now())`,
      first,
      item.id
    );
    await cases.addToCase(w.db, { opKey: op("add"), code: created.case.code, quantity: 3 }, w.ctx);
    expect(await count(w.db, `"WarehouseUnitPrice" p JOIN "WarehouseUnit" u ON u."id" = p."unitId" WHERE u."caseId" = $1 AND p."status" = 'VALIDATED' AND p."publicPrice" = 49.90`, created.case.id)).toBe(4);
  });

  it("a count follows the box: fewer → pieces missing and one discrepancy; more → the missing come back first", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[0];
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 10, print: false }, w.ctx);
    const placeBefore = await occupied(w, level.id);

    const lower = await cases.countCase(w.db, { opKey: op("cnt"), code: created.case.code, counted: 7 }, w.ctx);
    expect(lower).toMatchObject({ before: 10, counted: 7, missing: 3, found: 0, created: 0, case: { inBox: 7 } });
    expect(lower.exceptionId).toBeTruthy();
    expect(await count(w.db, `"WarehouseException" WHERE "id" = $1 AND "type" = 'COUNT_MISMATCH' AND "status" = 'OPEN'`, lower.exceptionId)).toBe(1);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "presence" = 'MISSING'`, created.case.id)).toBe(3);

    const higher = await cases.countCase(w.db, { opKey: op("cnt"), code: created.case.code, counted: 12 }, w.ctx);
    expect(higher).toMatchObject({ before: 7, counted: 12, found: 3, created: 2, missing: 0, case: { inBox: 12 } });
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "presence" = 'MISSING'`, created.case.id)).toBe(0);

    const same = await cases.countCase(w.db, { opKey: op("cnt"), code: created.case.code, counted: 12 }, w.ctx);
    expect(same).toMatchObject({ before: 12, counted: 12, found: 0, created: 0, missing: 0 });
    expect(await occupied(w, level.id)).toBe(placeBefore);
    await noDrift(w);
  });

  it("the box moves whole: one place moves, its pieces follow; a piece taken out alone counts on its own", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const [a, b, c] = w.levels;
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: a.id, quantity: 6, print: false }, w.ctx);
    const [aBefore, bBefore] = [await occupied(w, a.id), await occupied(w, b.id)];

    const moved = await cases.moveCase(w.db, { opKey: op("mv"), code: created.case.code, toLocationId: b.id }, w.ctx);
    expect(moved).toMatchObject({ result: "MOVED", case: { inBox: 6, locationShortCode: b.shortCode } });
    expect([await occupied(w, a.id), await occupied(w, b.id)]).toEqual([aBefore - 1, bBefore + 1]);
    expect((await cases.moveCase(w.db, { opKey: op("mv"), code: created.case.code, toLocationId: b.id }, w.ctx)).result).toBe("ALREADY_THERE");

    // Scanning the box in « Déplacer » moves the box too.
    const scan = await units.resolveScan(w.db, created.case.code);
    if (scan.kind !== "UNIT") throw new Error("scan");
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: scan.unit.id, toLocationId: c.id, reason: "Réorganisation" }, w.ctx);
    expect((await cases.getCaseDetail(w.db, created.case.code)).locationId).toBe(c.id);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "currentLocationId" = $2`, created.case.id, c.id)).toBe(6);
    expect(await occupied(w, b.id)).toBe(bBefore);

    // One piece taken out of the box on purpose: the box keeps its place, the piece takes one where it goes.
    const cBefore = await occupied(w, c.id);
    const piece = (await units.resolveScan(w.db, created.case.code)) as Extract<units.ScanResolution, { kind: "UNIT" }>;
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: piece.unit.id, toLocationId: a.id, reason: "Exposition", pieceOnly: true }, w.ctx);
    expect(await occupied(w, c.id)).toBe(cBefore);
    expect(await occupied(w, a.id)).toBe(aBefore);
    const detail = await cases.getCaseDetail(w.db, created.case.code);
    expect(detail).toMatchObject({ inBox: 5, elsewhere: 1 });
    expect(detail.piecesElsewhere[0]).toMatchObject({ unitId: piece.unit.id, locationShortCode: a.shortCode });

    // Put back in the box: it frees that place again.
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: piece.unit.id, toLocationId: c.id, reason: "Remise en boîte", pieceOnly: true }, w.ctx);
    expect(await occupied(w, a.id)).toBe(aBefore - 1);
    expect(await inBox(w, created.case.code)).toBe(6);
    await noDrift(w);
  });

  it("a piece sold or lost leaves the box without freeing its place; an empty box is retired and gives its place back", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[0];
    const before = await occupied(w, level.id);
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 2, print: false }, w.ctx);
    const [p1, p2] = (await w.db.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "WarehouseUnit" WHERE "caseId" = $1 ORDER BY "id"`, created.case.id)).map((r) => r.id);

    await units.markUnitOut(w.db, { opKey: op("out"), unitId: p1, outReason: "SOLD", reason: "Vendue" }, admin);
    await units.markUnitMissing(w.db, { opKey: op("mis"), unitId: p2, reason: "Pas trouvée" }, w.ctx);
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect((await units.resolveScan(w.db, created.case.code)).kind).toBe("CASE");

    await expectCode(cases.retireCase(w.db, { opKey: op("ret"), code: created.case.code, reason: "x" }, w.ctx), "INVALID_INPUT");
    await cases.addToCase(w.db, { opKey: op("add"), code: created.case.code, quantity: 1 }, w.ctx);
    await expectCode(cases.retireCase(w.db, { opKey: op("ret"), code: created.case.code, reason: "Plus utilisée" }, w.ctx), "UNIT_STATE_CONFLICT");
    await cases.countCase(w.db, { opKey: op("cnt"), code: created.case.code, counted: 0 }, w.ctx);

    const retired = await cases.retireCase(w.db, { opKey: op("ret"), code: created.case.code, reason: "Plus utilisée" }, w.ctx);
    expect(retired.case).toMatchObject({ inBox: 0, locationShortCode: null });
    expect(await occupied(w, level.id)).toBe(before);
    const scan = await units.resolveScan(w.db, created.case.code);
    expect(scan.kind).toBe("CASE");
    if (scan.kind === "CASE") expect(scan.case.status).toBe("RETIRED");
    await expectCode(cases.addToCase(w.db, { opKey: op("add"), code: created.case.code, quantity: 1 }, w.ctx), "UNIT_STATE_CONFLICT");
    await noDrift(w);
  });

  it("the repair pass sees a waiting box as one: no task, and no reserved place, for each of its other pieces", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.receiving.id, quantity: 4, print: false }, w.ctx);
    expect(created.taskId).toBeTruthy();
    expect((await findPutawayIssues(w.db, w.site.id)).filter((i) => i.type === "MISSING_TASK")).toEqual([]);
    await healSite(w.db, { siteId: w.site.id, fix: true }, w.ctx);
    expect(await count(w.db, `"WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId" WHERE u."caseId" = $1 AND t."status" IN ('PENDING', 'RESERVED')`, created.case.id)).toBe(1);
  });

  it("a box set down at the reception desk is put away as one", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.receiving.id, quantity: 4, print: false }, w.ctx);
    expect(created.taskId).toBeTruthy();
    expect((await cases.getCaseDetail(w.db, created.case.code)).putaway).toMatchObject({ taskId: created.taskId });
    const level = w.levels[2];
    const before = await occupied(w, level.id);
    const scan = await units.resolveScan(w.db, created.case.code);
    if (scan.kind !== "UNIT") throw new Error("scan");
    const done = await putaway.confirmPutaway(w.db, { opKey: op("pa"), unitId: scan.unit.id, locationId: level.id }, w.ctx);
    expect(done).toMatchObject({ result: "MOVED", boxPieces: 3 });
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect(await occupied(w, w.receiving.id)).toBe(0);
    expect((await cases.getCaseDetail(w.db, created.case.code)).putaway).toBeNull();
    await noDrift(w);
  });

  it("a count of a level finds the box elsewhere: confirmed, the whole box moves there and is counted in one scan", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const [a, b] = w.levels;
    const created = await cases.createCase(
      w.db,
      { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: a.id, quantity: 5, print: false },
      w.ctx
    );
    const batch = await batches.createBatch(w.db, { siteId: w.site.id, kind: "STOCK_TAKE", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, title: "Reprise" }, w.ctx);
    const { session } = await batches.openCountSession(w.db, { batchId: batch.id, locationId: b.id }, w.ctx);
    const scan = await units.resolveScan(w.db, created.case.code);
    if (scan.kind !== "UNIT") throw new Error("scan");
    await expectCode(batches.stockTakeScanUnit(w.db, { opKey: op("st"), sessionId: session.id, unitId: scan.unit.id }, w.ctx), "CONFIRMATION_REQUIRED");
    const [aBefore, bBefore] = [await occupied(w, a.id), await occupied(w, b.id)];
    const r = await batches.stockTakeScanUnit(w.db, { opKey: op("st"), sessionId: session.id, unitId: scan.unit.id, confirmMove: true }, w.ctx);
    expect(r.result).toBe("MOVED_HERE");
    expect(r.countedInSession).toBe(5);
    expect([await occupied(w, a.id), await occupied(w, b.id)]).toEqual([aBefore - 1, bBefore + 1]);
    expect((await cases.getCaseDetail(w.db, created.case.code)).locationId).toBe(b.id);
    await noDrift(w);
  });

  it("refuses what makes no sense: another site's place, a structure marker, an article of another family on a level", async () => {
    const w = await makeBoxWorld();
    const other = await makeBoxWorld();
    const item = await makeItem(w.db);
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: other.levels[0].id, quantity: 1 }, w.ctx), "SITE_MISMATCH");
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.levels[0].id, quantity: units.MAX_CASE_QTY + 1 }, w.ctx), "INVALID_INPUT");
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.levels[0].id, quantity: 1, ownerKind: "PARTNER" }, w.ctx), "INVALID_INPUT");
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.quarantine.id, quantity: 1 }, w.ctx), "WRONG_CODE_TYPE");
  });

  it("the counter check counts a box as one place, whatever it holds", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[0];
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 30, print: false }, w.ctx);
    await noDrift(w);
    // A drifted counter is put back to one place for the box, not thirty.
    await w.db.$executeRawUnsafe(`UPDATE "WarehouseLocation" SET "occupiedCount" = 30 WHERE "id" = $1`, level.id);
    const fixed = await locations.reconcileLocationCounters(w.db, { siteId: w.site.id, fix: true });
    expect(fixed.drifts.find((d) => d.locationId === level.id)).toMatchObject({ occupiedCount: 30, actualOccupied: 1 });
    expect(await occupied(w, level.id)).toBe(1);
    expect(await inBox(w, created.case.code)).toBe(30);
  });

  it("boxes are for our own stock only: a depositor's pieces or an unknown owner are refused", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const level = w.levels[0];
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 3, ownerKind: "PARTNER", ownerPartnerId: w.partner.id }, w.ctx), "UNIT_STATE_CONFLICT");
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: level.id, quantity: 3, ownerKind: "UNKNOWN" }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("a box only stands on a « Boîtes » level; a pair never goes on one, and putaway proposes only the right kind", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const [boxLevel, shoeLevel] = w.levels;
    await locations.setLevelsFamily(w.db, { ids: [boxLevel.id], productFamily: "BOXES" });

    // A box on a shoe level is refused; on the boxes level it is accepted.
    await expectCode(cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: shoeLevel.id, quantity: 3, print: false }, w.ctx), "FAMILY_MISMATCH");
    const created = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: boxLevel.id, quantity: 3, print: false }, w.ctx);
    expect(created.case.locationId).toBe(boxLevel.id);
    await expectCode(cases.moveCase(w.db, { opKey: op("mv"), code: created.case.code, toLocationId: shoeLevel.id }, w.ctx), "FAMILY_MISMATCH");

    // A box left at the reception desk is proposed the boxes level only.
    const desk = await cases.createCase(w.db, { opKey: op("box"), siteId: w.site.id, itemId: item.id, locationId: w.receiving.id, quantity: 2, print: false }, w.ctx);
    expect(desk.taskId).not.toBeNull();
    await putaway.proposeDestinations(w.db, { siteId: w.site.id }, w.ctx);
    const reserved = await w.db.$queryRawUnsafe<{ proposedLocationId: string | null }[]>(`SELECT "proposedLocationId" FROM "WarehousePutawayTask" WHERE "id" = $1`, desk.taskId);
    expect(reserved[0].proposedLocationId).toBe(boxLevel.id);
    await noDrift(w);
  });
});
