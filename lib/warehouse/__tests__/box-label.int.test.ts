import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import { classifyScan } from "../codes";
import { layoutLabel } from "../labels";
import * as putaway from "../putaway";
import * as units from "../units";
import { HAS_DB, closeTestDb, count, makeBoxWorld, makeItem, makeReceivingBatch, makeWorld, op } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

describe("box code", () => {
  it("is its own kind of scan, read through a QWERTZ wedge and caps", () => {
    expect(classifyScan("BOX-CH01-7F3A9C21")).toEqual({ kind: "CASE_LABEL", code: "BOX-CH01-7F3A9C21" });
    expect(classifyScan("box-ch01-7f3a9c21").kind).toBe("CASE_LABEL");
    expect(classifyScan("BOX'CH01'7F3A9C21").kind).toBe("CASE_LABEL");
    expect(classifyScan("CH01-A-R01-T01-N01").kind).toBe("LOCATION");
  });

  it("box label prints the model, never a quantity, and no bare size system", () => {
    const texts = (sizeLabel: string | null) =>
      layoutLabel({ kind: "CASE", code: "BOX-CH01-ABCDEF00", title: "Nike Pro Hyperwarm Hood", sizeLabel, quantity: 21 }, 50, 30).texts.map((t) => t.text);
    expect(texts("US US")[0]).toBe("BOITE");
    expect(texts("US US").slice(1, -1).join(" ")).toBe("Nike Pro Hyperwarm Hood");
    expect(texts("US US").at(-1)).toBe("BOX-CH01-ABCDEF00");
    expect(texts("M")).toContain("Taille M");
    expect(texts("US US").join(" ")).not.toContain("21");
  });
});

d("box of identical pieces under one label", () => {
  const occupied = async (w: Awaited<ReturnType<typeof makeWorld>>, id: string) =>
    (await w.db.$queryRawUnsafe<{ n: number }[]>(`SELECT "occupiedCount" AS n FROM "WarehouseLocation" WHERE "id" = $1`, id))[0].n;

  it("one scan receives N pieces, one label, one place; the box moves and leaves as one", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    await batches.addBatchLines(w.db, batch.id, [{ itemId: item.id, gtin: item.gtin, expectedQty: 5 }]);

    const r = await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW", quantity: 5 }, w.ctx);
    expect(r.case?.quantity).toBe(5);
    expect(r.case?.unitIds).toHaveLength(5);
    expect(r.case?.code).toMatch(/^BOX-[A-Z]{2}[0-9]{2}-[0-9A-F]{8}$/);
    expect(r.exception).toBeNull();
    expect((await batches.listBatchLines(w.db, batch.id))[0].receivedQty).toBe(5);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1`, r.case!.id)).toBe(5);
    expect(await count(w.db, `"WarehousePrintJob" WHERE "objectId" = ANY($1::text[])`, r.case!.unitIds)).toBe(1);
    expect(await count(w.db, `"WarehousePutawayTask" WHERE "unitId" = ANY($1::text[]) AND "status" IN ('PENDING','RESERVED')`, r.case!.unitIds)).toBe(1);
    expect(await occupied(w, w.cart.id)).toBe(1);

    const scan = await units.resolveScan(w.db, r.case!.code);
    expect(scan.kind).toBe("UNIT");
    if (scan.kind !== "UNIT") throw new Error("scan");
    expect(scan.via).toBe("CASE");
    expect(scan.case?.present).toBe(5);
    expect(scan.unit.caseCode).toBe(r.case!.code);

    const level = w.levels[0];
    const before = await occupied(w, level.id);
    const moved = await putaway.confirmPutaway(w.db, { opKey: op("pa"), unitId: scan.unit.id, locationId: level.id }, w.ctx);
    expect(moved.result).toBe("MOVED");
    expect(moved.boxPieces).toBe(4);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "currentLocationId" = $2`, r.case!.id, level.id)).toBe(5);
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect(await occupied(w, w.cart.id)).toBe(0);

    // Pieces leave one by one: the place frees only with the last one.
    const [a, b, c, d2, e] = r.case!.unitIds;
    for (const id of [a, b, c, d2]) await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: id, reason: "Test pièce sortie" }, w.ctx);
    expect(await occupied(w, level.id)).toBe(before + 1);
    expect((await units.resolveScan(w.db, r.case!.code)).kind).toBe("UNIT");
    await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: e, reason: "Test pièce sortie" }, w.ctx);
    expect(await occupied(w, level.id)).toBe(before);
  });

  it("a piece leaving before putaway hands the task to the rest of the box", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW", quantity: 3 }, w.ctx);
    await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: r.unit.id, reason: "Une de trop" }, w.ctx);
    expect(await count(w.db, `"WarehousePutawayTask" WHERE "unitId" = ANY($1::text[]) AND "status" IN ('PENDING','RESERVED')`, r.case!.unitIds)).toBe(1);
    expect(await occupied(w, w.cart.id)).toBe(1);
  });

  it("a box is permanent: created with one piece, refilled later straight into it on its shelf, its stock read live", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW", quantity: 1, asBox: true }, w.ctx);
    expect(r.case?.refilled).toBe(false);
    expect(r.case?.total).toBe(1);
    expect(r.print.status).toBe("QUEUED");
    const level = w.levels[0];
    await putaway.confirmPutaway(w.db, { opKey: op("pa"), unitId: r.unit.id, locationId: level.id }, w.ctx);
    const before = await occupied(w, level.id);

    // Restocking the box = restocking a place: the pieces go into it where it stands. No label, nothing to put away.
    const batch2 = await makeReceivingBatch(w);
    const more = await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch2.id, caseCode: r.case!.code.toLowerCase(), condition: "NEW", quantity: 20 }, w.ctx);
    expect(more.case).toMatchObject({ id: r.case!.id, code: r.case!.code, quantity: 20, total: 21, refilled: true, locationShortCode: level.shortCode });
    expect(more.print.status).toBe("NOT_QUEUED");
    expect(more.taskId).toBeNull();
    expect(await count(w.db, `"WarehousePrintJob" WHERE "objectId" = ANY($1::text[])`, more.case!.unitIds)).toBe(0);
    expect(await count(w.db, `"WarehousePutawayTask" WHERE "unitId" = ANY($1::text[]) AND "status" IN ('PENDING','RESERVED')`, more.case!.unitIds)).toBe(0);
    expect(more.unit.caseQty).toBe(21);
    expect(more.unit.currentLocationId).toBe(level.id);
    expect(await occupied(w, level.id)).toBe(before);
    expect(await count(w.db, `"WarehouseUnit" WHERE "caseId" = $1 AND "currentLocationId" = $2`, r.case!.id, level.id)).toBe(21);
    expect(await count(w.db, `"WarehouseCaseEvent" WHERE "caseId" = $1 AND "type" = 'ADD' AND "delta" = 20 AND "quantityAfter" = 21`, r.case!.id)).toBe(1);

    // Pieces to check do not go into the box.
    await expect(
      batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch2.id, caseCode: r.case!.code, condition: "USED", quantity: 1 }, w.ctx)
    ).rejects.toMatchObject({ code: "UNIT_STATE_CONFLICT" });

    await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: more.unit.id, reason: "Une de trop" }, w.ctx);
    expect(await occupied(w, level.id)).toBe(before);
    const scan = await units.resolveScan(w.db, r.case!.code);
    if (scan.kind !== "UNIT") throw new Error("scan");
    expect(scan.case?.present).toBe(20);
    expect(scan.unit.caseQty).toBe(20);

    const other = await makeItem(w.db);
    await expect(batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch2.id, caseCode: r.case!.code, itemId: other.id, condition: "NEW", quantity: 1 }, w.ctx)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("refuses a box above the limit", async () => {
    const w = await makeBoxWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    await expect(batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW", quantity: units.MAX_CASE_QTY + 1 }, w.ctx)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });
});
