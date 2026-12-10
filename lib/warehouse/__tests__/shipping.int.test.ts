import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as putaway from "../putaway";
import * as sales from "../sales";
import { getShippingBoard, reserveForShipping, scanForShipping, setShippingSource, type ShippingLineInput } from "../shipping";
import * as units from "../units";
import { HAS_DB, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

/** One of our own pairs, controlled and on a level (`deposit`: a partner's, kept for storage only). */
async function shelved(w: World, itemId: string, level = 0, deposit = false) {
  const batch = await makeReceivingBatch(w, deposit ? {} : { flow: "OWN_STOCK", ownerKind: "OWN", ownerPartnerId: null });
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[level].id, reason: "Rangement test" }, w.ctx);
  return unit;
}

const line = (gtin: string, ref: string): ShippingLineInput => ({
  channel: "TESTCHANNEL",
  channelLabel: "Canal test",
  orderRef: `#${ref}`,
  orderKey: ref,
  lineRef: `line-${ref}`,
  productName: "Modèle",
  sizeLabel: "EU 42",
  gtin,
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  units: [{ stage: "NOT_BOUGHT", tracking: null, supplierRef: null, eta: null }],
});

describe.skipIf(!HAS_DB)("shipping — scan a pair, reserve it for its order", () => {
  const flags = { module: process.env.WAREHOUSE_MODULE_ENABLED, link: process.env.WAREHOUSE_SALES_LINK_ENABLED };
  let lines: ShippingLineInput[] = [];
  beforeAll(() => {
    process.env.WAREHOUSE_MODULE_ENABLED = "true";
    process.env.WAREHOUSE_SALES_LINK_ENABLED = "true";
    setShippingSource({ list: async () => ({ lines, warnings: [], at: new Date().toISOString() }), trackingKeys: (c) => [c] });
  });
  afterAll(async () => {
    setShippingSource(null);
    process.env.WAREHOUSE_MODULE_ENABLED = flags.module;
    process.env.WAREHOUSE_SALES_LINK_ENABLED = flags.link;
    await closeTestDb();
  });

  it("goes from the shelf address to a reservation, and refuses a second pair for the same order", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const first = await shelved(w, item.id, 0);
    const second = await shelved(w, item.id, 1);
    const ref = randomUUID().slice(0, 8);
    lines = [line(item.gtin as string, ref)];

    const board = await getShippingBoard(w.db);
    if (!board.available) throw new Error(board.reason);
    expect(board.rows).toHaveLength(1);
    expect(board.rows[0]).toMatchObject({ step: "PICK", pair: { allocationId: null } });
    expect(board.rows[0].pair?.locationCode).toBeTruthy();

    const scanned = await scanForShipping(w.db, second.labelCode);
    expect(scanned).toMatchObject({ kind: "PAIR", message: "Une commande attend cette paire.", pair: { unitId: second.id, blockers: [] } });

    const gesture = { opKey: op("sh"), unitId: second.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` };
    const done = await reserveForShipping(w.db, gesture, w.ctx);
    expect((await reserveForShipping(w.db, gesture, w.ctx)).allocationId).toBe(done.allocationId);
    await expectCode(reserveForShipping(w.db, { ...gesture, opKey: op("sh"), unitId: first.id }, w.ctx), "ALREADY_ALLOCATED");

    const after = await getShippingBoard(w.db);
    if (!after.available) throw new Error(after.reason);
    expect(after.rows[0].pair).toMatchObject({ unitId: second.id, allocationId: done.allocationId });
    expect(await scanForShipping(w.db, second.labelCode)).toMatchObject({ message: "Cette paire est réservée pour cette commande." });

    // Undone: the pair is free again and the order is offered a shelf pair.
    await sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: done.allocationId, reason: "Erreur de paire" }, w.ctx);
    const back = await getShippingBoard(w.db);
    if (!back.available) throw new Error(back.reason);
    expect(back.rows[0].pair?.allocationId).toBeNull();
  });

  it("never gives a depositor's stored pair to an order", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const pair = await shelved(w, item.id, 0, true);
    const ref = randomUUID().slice(0, 8);
    lines = [line(item.gtin as string, ref)];
    const board = await getShippingBoard(w.db);
    if (!board.available) throw new Error(board.reason);
    expect(board.rows[0]).toMatchObject({ step: "TO_BUY", pair: null });
    expect((await scanForShipping(w.db, pair.labelCode)).pair?.blockers.join(" ")).toContain("déposant");
    await expectCode(reserveForShipping(w.db, { opKey: op("sh"), unitId: pair.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("refuses a pair of another model, and says when no order waits", async () => {
    const w = await makeWorld();
    const wanted = await makeItem(w.db);
    const other = await makeItem(w.db);
    const pair = await shelved(w, other.id);
    const ref = randomUUID().slice(0, 8);
    lines = [line(wanted.gtin as string, ref)];
    await expectCode(reserveForShipping(w.db, { opKey: op("sh"), unitId: pair.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` }, w.ctx), "CONFLICT");
    expect(await scanForShipping(w.db, pair.labelCode)).toMatchObject({ kind: "PAIR", message: "Aucune commande n'attend cette paire.", rows: [] });
  });
});
