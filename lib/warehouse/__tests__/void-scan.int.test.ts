import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as units from "../units";
import { HAS_DB, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("void a receiving scan while the batch is still open", () => {
  it("a second scan of the same box leaves the batch, and the batch can then be cancelled", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    await batches.addBatchLines(w.db, batch.id, [{ itemId: item.id, gtin: item.gtin, expectedQty: 1 }]);
    const first = await receiveOne(w, batch.id, item.id);
    const extra = await receiveOne(w, batch.id, item.id);
    expect((await batches.getBatchDetail(w.db, batch.id)).totals.identified).toBe(2);
    expect((await batches.listBatchLines(w.db, batch.id))[0].receivedQty).toBe(1);

    const voided = await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: extra.unit.id, reason: "Scannée deux fois, une seule boîte" }, w.ctx);
    expect(voided.alreadyVoided).toBe(false);
    expect(voided.unit.presence).toBe("OUT");
    expect((await units.getUnitDetail(w.db, extra.unit.id)).scanVoidable).toBe(false);
    expect((await batches.getBatchDetail(w.db, batch.id)).totals.identified).toBe(1);
    expect((await batches.getBatch(w.db, batch.id)).unitCount).toBe(1);
    // The second box was a surplus: it was not counted on the line, so the line stays at 1.
    expect((await batches.listBatchLines(w.db, batch.id))[0].receivedQty).toBe(1);

    const again = await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: extra.unit.id }, w.ctx);
    expect(again.alreadyVoided).toBe(true);
    expect((await batches.listBatchLines(w.db, batch.id))[0].receivedQty).toBe(1);

    await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: first.unit.id }, w.ctx);
    expect((await batches.getBatch(w.db, batch.id)).unitCount).toBe(0);
    expect((await batches.listBatchLines(w.db, batch.id))[0].receivedQty).toBe(0);
    const cancelled = await batches.setBatchStatus(w.db, { batchId: batch.id, action: "CANCEL" });
    expect(cancelled.status).toBe("CANCELLED");
  });

  it("the label of a cancelled scan no longer comes out", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    const jobs = () => w.db.$queryRaw<{ status: string }[]>`SELECT "status" FROM "WarehousePrintJob" WHERE "objectType" = 'UNIT' AND "objectId" = ${r.unit.id}`;
    expect((await jobs()).map((j) => j.status)).toEqual(["QUEUED"]);
    await batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: r.unit.id }, w.ctx);
    expect((await jobs()).map((j) => j.status)).toEqual(["CANCELLED"]);
  });

  it("a closed batch refuses the cancel", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    await batches.closeBatch(w.db, { batchId: batch.id }, w.ctx);
    await expectCode(batches.voidReceivedScan(w.db, { opKey: op("void"), unitId: r.unit.id }, w.ctx), "BATCH_NOT_OPEN");
    expect((await units.getUnitDetail(w.db, r.unit.id)).scanVoidable).toBe(false);
  });
});
