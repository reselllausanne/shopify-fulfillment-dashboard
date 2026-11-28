import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import { HAS_DB, closeTestDb, makeItem, makeReceivingBatch, makeWorld, op } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("a pair that is not new / a box that is not perfect is set aside by itself", () => {
  const cases: [string, Partial<batches.ReceiveUnitInput>, boolean][] = [
    ["new + good box", { condition: "NEW", boxCondition: "GOOD" }, false],
    ["used", { condition: "USED" }, true],
    ["damaged pair", { condition: "DAMAGED" }, true],
    ["damaged box", { condition: "NEW", boxCondition: "DAMAGED" }, true],
    ["no box", { condition: "NEW", boxCondition: "MISSING" }, true],
  ];
  for (const [label, patch, held] of cases) {
    it(`${label}: ${held ? "quarantine, blocked, no putaway task" : "normal flow"}`, async () => {
      const w = await makeWorld();
      const batch = await makeReceivingBatch(w);
      const item = await makeItem(w.db);
      const r = await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, ...patch }, w.ctx);
      const res: any = (r as any).result ?? r;
      expect(res.unit.qcState).toBe(held ? "QUARANTINE" : "PENDING");
      expect(res.unit.saleState).toBe(held ? "BLOCKED" : "STORAGE_ONLY");
      expect(Boolean(res.taskId)).toBe(!held);
    });
  }
});
