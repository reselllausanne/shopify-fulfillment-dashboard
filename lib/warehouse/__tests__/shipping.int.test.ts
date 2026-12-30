import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as pricing from "../pricing";
import * as putaway from "../putaway";
import { applyLineFates } from "../saleLines";
import * as sales from "../sales";
import { getShippingBoard, releaseCancelledHold, reserveForShipping, scanForShipping, setShippingSource, type ShippingLineInput } from "../shipping";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, count, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

/** One of our own pairs, controlled and on a level (`deposit`: a pair of the world's partner, whose agreement is ACTIVE; no price until someone enters one). */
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

    const scanned = await scanForShipping(w.db, first.labelCode);
    expect(scanned).toMatchObject({ kind: "PAIR", message: "Une commande attend cette paire.", pair: { unitId: first.id, blockers: [] } });

    // Same model, both ours: any of the identical pairs is taken, the one the choice names or another.
    const gesture = { opKey: op("sh"), unitId: first.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` };
    const done = await reserveForShipping(w.db, gesture, w.ctx);
    expect((await reserveForShipping(w.db, gesture, w.ctx)).allocationId).toBe(done.allocationId);
    // The order has its pair; the other identical pair in hand takes its place (the first is free again)…
    const swapped = await reserveForShipping(w.db, { ...gesture, opKey: op("sh"), unitId: second.id }, w.ctx);
    expect(swapped.unitId).toBe(second.id);
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "lineRef" = $1 AND "status" = 'ACTIVE'`, `line-${ref}`)).toBe(1);
    // …and back again: still one pair for the order.
    const back1 = await reserveForShipping(w.db, { ...gesture, opKey: op("sh") }, w.ctx);
    expect(back1.unitId).toBe(first.id);
    // A pair of another article is never taken.
    const other = await makeItem(w.db);
    const stranger = await shelved(w, other.id, 0);
    await expectCode(reserveForShipping(w.db, { ...gesture, opKey: op("sh"), unitId: stranger.id }, w.ctx), "CONFLICT");

    const after = await getShippingBoard(w.db);
    if (!after.available) throw new Error(after.reason);
    expect(after.rows[0].pair).toMatchObject({ unitId: first.id, allocationId: back1.allocationId });
    expect(await scanForShipping(w.db, first.labelCode)).toMatchObject({ message: "Cette paire est réservée pour cette commande." });
    const done2 = back1;

    // Undone: the pair is free again and the order is offered a shelf pair.
    await sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: done2.allocationId, reason: "Erreur de paire" }, w.ctx);
    const back = await getShippingBoard(w.db);
    if (!back.available) throw new Error(back.reason);
    expect(back.rows[0].pair?.allocationId).toBeNull();
  });

  it("never gives an order a depositor's pair that has no price", async () => {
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

  it("hands an order the cheapest sellable pair, own or depositor, with no per-pair authorisation, and freezes its price", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const mine = await shelved(w, item.id, 0);
    const theirs = await shelved(w, item.id, 1, true);
    await pricing.setUnitPrice(w.db, { opKey: op("pr"), unitId: mine.id, publicPrice: 200 }, admin);
    await pricing.setUnitPrice(w.db, { opKey: op("pr"), unitId: theirs.id, publicPrice: 180 }, admin);
    const ref = randomUUID().slice(0, 8);
    lines = [line(item.gtin as string, ref)];

    // The depositor's pair stays « stockage seul »: it is the cheapest, so it is the one the board names.
    expect((await units.getUnitSummary(w.db, theirs.id)).saleState).toBe("STORAGE_ONLY");
    const board = await getShippingBoard(w.db);
    if (!board.available) throw new Error(board.reason);
    expect(board.rows[0]).toMatchObject({ step: "PICK", pair: { unitId: theirs.id, allocationId: null } });

    // Another pair at another price is not the pair that sells.
    const gesture = { opKey: op("sh"), unitId: theirs.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` };
    await expectCode(reserveForShipping(w.db, { ...gesture, opKey: op("sh"), unitId: mine.id }, w.ctx), "UNIT_STATE_CONFLICT");
    const done = await reserveForShipping(w.db, gesture, w.ctx);
    const frozen = (await w.db.$queryRaw<{ terms: any }[]>`SELECT "terms" FROM "WarehouseSaleAllocation" WHERE "id" = ${done.allocationId}`)[0].terms;
    expect(frozen).toMatchObject({ priceChf: 180, priceSource: "VALIDATED", ownerKind: "PARTNER" });

    // A cheaper pair received later does not take the order's pair away.
    const cheaper = await shelved(w, item.id, 2);
    await pricing.setUnitPrice(w.db, { opKey: op("pr"), unitId: cheaper.id, publicPrice: 100 }, admin);
    const after = await getShippingBoard(w.db);
    if (!after.available) throw new Error(after.reason);
    expect(after.rows[0].pair).toMatchObject({ unitId: theirs.id, allocationId: done.allocationId });
  });

  it("a pair still reserved for a cancelled order is named as such, so the desk gives it back at the scan", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const pair = await shelved(w, item.id);
    const ref = randomUUID().slice(0, 8);
    lines = [line(item.gtin as string, ref)];
    const done = await reserveForShipping(w.db, { opKey: op("sh"), unitId: pair.id, channel: "TESTCHANNEL", lineRef: `line-${ref}` }, w.ctx);
    // An order that still ships keeps its pair: the desk cannot free it.
    await expectCode(releaseCancelledHold(w.db, { opKey: op("rc"), unitId: pair.id }, w.ctx), "UNIT_STATE_CONFLICT");
    // The customer cancels: the channel no longer lists the line.
    lines = [];
    await applyLineFates(w.db, [{ channel: "TESTCHANNEL", lineRef: `line-${ref}`, fate: "CANCELLED", note: "Commande annulée" }]);
    const held = await scanForShipping(w.db, pair.labelCode);
    expect(held.pair?.cancelledHold).toEqual({ allocationId: done.allocationId, orderRef: `#${ref}` });
    expect(held.pair?.blockers.join(" ")).toContain("réservée pour la commande");
    expect(await releaseCancelledHold(w.db, { opKey: op("rc"), unitId: pair.id }, w.ctx)).toEqual({ released: true, orderRef: `#${ref}` });
    expect(await releaseCancelledHold(w.db, { opKey: op("rc"), unitId: pair.id }, w.ctx)).toEqual({ released: false, orderRef: null });
    const free = await scanForShipping(w.db, pair.labelCode);
    expect(free).toMatchObject({ kind: "PAIR", message: "Aucune commande n'attend cette paire.", rows: [] });
    expect(free.pair?.cancelledHold).toBeUndefined();
    expect(free.pair?.blockers).toEqual([]);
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
