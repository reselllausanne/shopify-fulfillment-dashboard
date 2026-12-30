import { afterAll, describe, expect, it } from "vitest";
import * as partnerView from "../partnerView";
import * as putaway from "../putaway";
import { intakeCustomerReturn } from "../returnIntake";
import * as sales from "../sales";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, count, expectCode, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);

const LINE = (n: string) => ({ channel: "shopify", orderRef: `#${n}`, lineRef: `line-${n}` });

/** One pair received, controlled and put away on a level. */
async function shelved(w: World, itemId: string, level = 0) {
  const batch = await makeReceivingBatch(w);
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[level].id, reason: "Rangement test" }, w.ctx);
  return unit;
}

const occupied = async (w: World, locationId: string) =>
  (await w.db.$queryRaw<{ n: number }[]>`SELECT "occupiedCount" AS n FROM "WarehouseLocation" WHERE "id" = ${locationId}`)[0].n;

d("sales seam — a pair leaves for an order line and can come back", () => {
  afterAll(closeTestDb);

  it("lists the pairs that answer a GTIN, with their address, and hides a reserved pair", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, 0);
    const b = await shelved(w, item.id, 1);
    const found = await sales.listSaleCandidates(w.db, [`0${item.gtin}`], { allowStorageOnly: true });
    expect(found.map((c) => c.unitId).sort()).toEqual([a.id, b.id].sort());
    expect(found[0].locationCode).toBeTruthy();
    expect(found[0].blockers).toEqual([]);
    // Strict mode (no override): the depositor entered no price, so the pair is listed with that blocker (no sale right is asked any more).
    const strict = await sales.listSaleCandidates(w.db, [item.gtin as string]);
    expect(strict[0].blockers).toEqual(["pas de prix saisi par le déposant"]);
    expect(strict[0]).toMatchObject({ sellable: false, priceChf: null });

    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: a.id, ...LINE("1001"), allowStorageOnly: true }, w.ctx);
    const after = await sales.listSaleCandidates(w.db, [item.gtin as string], { allowStorageOnly: true });
    expect(after.map((c) => c.unitId)).toEqual([b.id]);
  });

  it("reserves once per pair, is idempotent for the same line, and refuses another line", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const first = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("2001"), allowStorageOnly: true }, w.ctx);
    expect(first.warnings.join(" ")).toMatch(/non vendable/);
    const again = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("2001"), allowStorageOnly: true }, w.ctx);
    expect(again.allocationId).toBe(first.allocationId);
    await expectCode(sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("2002"), allowStorageOnly: true }, w.ctx), "ALREADY_ALLOCATED");
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, unit.id)).toBe(1);
  });

  it("refuses a pair in quarantine, not controlled, or not sale-authorised without the override", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const { unit } = await receiveOne(w, batch.id, item.id);
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PENDING" }, w.ctx);
    const err = await expectCode(sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("3001"), allowStorageOnly: true }, w.ctx), "UNIT_STATE_CONFLICT");
    expect(err.details.blockers).toContain("contrôle non validé");
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
    await expectCode(sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("3001") }, w.ctx), "UNIT_STATE_CONFLICT");
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "QUARANTINE", reason: "Semelle abîmée" }, w.ctx);
    await expectCode(sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("3001"), allowStorageOnly: true }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("a cancelled order frees the pair, which stays at its address", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("4001"), allowStorageOnly: true }, w.ctx);
    await expectCode(sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: r.allocationId, reason: "" }, w.ctx), "INVALID_INPUT");
    const released = await sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: r.allocationId, reason: "Commande annulée par le client" }, w.ctx);
    expect(released.status).toBe("RELEASED");
    const now = await units.getUnitSummary(w.db, unit.id);
    expect(now.presence).toBe("PRESENT");
    expect(now.currentLocationId).toBe(w.levels[0].id);
    // Free again for another order.
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("4002"), allowStorageOnly: true }, w.ctx);
    // A released reservation cannot be shipped.
    await expectCode(sales.shipReservation(w.db, { opKey: op("sh"), allocationId: r.allocationId }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("shipping takes the pair out as SOLD, frees its place, and the depositor sees channel and date only", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    expect(await occupied(w, w.levels[0].id)).toBe(1);
    const r = await sales.reserveUnitForLine(
      w.db,
      { opKey: op("rs"), unitId: unit.id, channel: "galaxus_direct", orderRef: "70012345", lineRef: "gx-line-1", allowStorageOnly: true, terms: { orderDate: "2026-12-05T10:00:00Z" } },
      w.ctx
    );
    const key = op("sh");
    const shipped = await sales.shipReservation(w.db, { opKey: key, allocationId: r.allocationId }, w.ctx);
    expect(shipped.status).toBe("SHIPPED");
    // Same key again: replayed, nothing done twice.
    expect((await sales.shipReservation(w.db, { opKey: key, allocationId: r.allocationId }, w.ctx)).replayed).toBe(true);
    // Another key on a shipped reservation: no error, no second exit.
    expect((await sales.shipReservation(w.db, { opKey: op("sh"), allocationId: r.allocationId }, w.ctx)).status).toBe("SHIPPED");

    const now = await units.getUnitSummary(w.db, unit.id);
    expect(now).toMatchObject({ presence: "OUT", outReason: "SOLD", currentLocationId: null });
    expect(await occupied(w, w.levels[0].id)).toBe(0);
    expect(await count(w.db, `"WarehouseMovement" WHERE "unitId" = $1 AND "type" = 'OUT'`, unit.id)).toBe(1);

    const mine = await partnerView.listPartnerSales(w.db, w.partner.id);
    expect(mine.items[0]).toMatchObject({ id: unit.id, channel: "Galaxus", orderDate: "05.12.2026" });
    expect(JSON.stringify(mine)).not.toContain("70012345");
    await expectCode(sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: r.allocationId, reason: "Erreur de saisie" }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("ships in one gesture when the parcel already left, and refuses a pair reserved for another order", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, 0);
    const b = await shelved(w, item.id, 1);
    const done = await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: a.id, ...LINE("6001"), allowStorageOnly: true }, w.ctx);
    expect(done.status).toBe("SHIPPED");
    expect((await units.getUnitSummary(w.db, a.id)).presence).toBe("OUT");
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: b.id, ...LINE("6002"), allowStorageOnly: true }, w.ctx);
    await expectCode(sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: b.id, ...LINE("6003"), allowStorageOnly: true }, w.ctx), "ALREADY_ALLOCATED");
    // Reserved for this very line: the direct exit ships that reservation.
    expect((await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: b.id, ...LINE("6002"), allowStorageOnly: true }, w.ctx)).status).toBe("SHIPPED");
    // A pair already out cannot be sold twice.
    await expectCode(sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: a.id, ...LINE("6004"), allowStorageOnly: true }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  const allocationStatus = async (w: World, id: string) =>
    (await w.db.$queryRaw<{ status: string }[]>`SELECT "status" FROM "WarehouseSaleAllocation" WHERE "id" = ${id}`)[0].status;

  it("a pair declared missing gives its reservation back: the order takes another pair, and the found pair is free", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const twin = await shelved(w, item.id, 1);
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("7001"), allowStorageOnly: true }, w.ctx);
    const missing = await units.markUnitMissing(w.db, { opKey: op("ms"), unitId: unit.id, reason: "Introuvable au picking" }, w.ctx);
    expect(await allocationStatus(w, r.allocationId)).toBe("RELEASED");
    // It cannot leave for that order any more, and the order can take the twin on the shelf.
    await expectCode(sales.shipReservation(w.db, { opKey: op("sh"), allocationId: r.allocationId }, w.ctx), "UNIT_STATE_CONFLICT");
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: twin.id, ...LINE("7001"), allowStorageOnly: true }, w.ctx);
    // Found again: on its shelf, free, and its « introuvable » alert is closed.
    expect(await count(w.db, `"WarehouseException" WHERE "id" = $1 AND "status" = 'OPEN'`, missing.exceptionId)).toBe(1);
    await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[2].id, reason: "Retrouvée" }, w.ctx);
    expect(await count(w.db, `"WarehouseException" WHERE "id" = $1 AND "status" = 'RESOLVED'`, missing.exceptionId)).toBe(1);
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, unit.id)).toBe(0);
  });

  it("a pair put in quarantine, or corrected to another article, no longer leaves for the order that held it", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const other = await makeItem(w.db);
    const damaged = await shelved(w, item.id);
    const wrongSize = await shelved(w, item.id, 1);
    const a = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: damaged.id, ...LINE("7101"), allowStorageOnly: true }, w.ctx);
    const b = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: wrongSize.id, ...LINE("7102"), allowStorageOnly: true }, w.ctx);
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: damaged.id, qcState: "QUARANTINE", reason: "Semelle abîmée" }, w.ctx);
    expect(await allocationStatus(w, a.allocationId)).toBe("RELEASED");
    await units.correctUnitItem(w.db, { opKey: op("it"), unitId: wrongSize.id, itemId: other.id, reason: "Mauvaise taille à la réception" }, w.ctx);
    expect(await allocationStatus(w, b.allocationId)).toBe("RELEASED");
  });

  it("a return entered from the customer's file brings back the pair that left for that order, not a new pair of ours", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    // A depositor's pair (the world's default batch) leaves for order #8101.
    const unit = await shelved(w, item.id);
    await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: unit.id, ...LINE("8101"), allowStorageOnly: true }, w.ctx);
    const units0 = await count(w.db, `"WarehouseUnit" WHERE "itemId" = $1`, item.id);
    const key = op("ri");
    const back = await intakeCustomerReturn(w.db, { opKey: key, gtin: item.gtin as string, name: item.name, sizeLabel: item.sizeLabel, ok: true, orderRef: "8101", print: false }, w.ctx);
    expect(back.unit.id).toBe(unit.id);
    expect(back.unit).toMatchObject({ presence: "PRESENT", ownerKind: "PARTNER", labelCode: unit.labelCode });
    expect(back.print.status).toBe("NOT_QUEUED");
    expect(await count(w.db, `"WarehouseUnit" WHERE "itemId" = $1`, item.id)).toBe(units0);
    // The same gesture again (answer lost): the same pair, still no second one.
    const again = await intakeCustomerReturn(w.db, { opKey: key, gtin: item.gtin as string, name: item.name, sizeLabel: item.sizeLabel, ok: true, orderRef: "8101", print: false }, w.ctx);
    expect(again).toMatchObject({ replayed: true, unit: { id: unit.id } });
    // An order the stock never served: the pair is new to the warehouse, ours.
    const fresh = await intakeCustomerReturn(w.db, { opKey: op("ri"), gtin: item.gtin as string, name: item.name, sizeLabel: item.sizeLabel, ok: true, orderRef: "9999", print: false }, w.ctx);
    expect(fresh.unit.id).not.toBe(unit.id);
    expect(fresh.unit.ownerKind).toBe("OWN");
  });

  it("a customer return brings the sold pair back, to be checked, and it can be sold again", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: unit.id, ...LINE("8001"), allowStorageOnly: true }, w.ctx);
    expect((await partnerView.listPartnerSales(w.db, w.partner.id)).items).toHaveLength(1);

    const back = await sales.returnUnitToStock(
      w.db,
      { opKey: op("rt"), unitId: unit.id, locationId: w.cart.id, kind: "CUSTOMER_RETURN", returnRef: "RET-1" },
      w.ctx
    );
    expect(back.putawayTaskId).toBeTruthy();
    const now = await units.getUnitSummary(w.db, unit.id);
    expect(now).toMatchObject({ presence: "PRESENT", qcState: "PENDING", saleState: "STORAGE_ONLY", outReason: null, currentLocationId: w.cart.id });
    // No longer a sale for the depositor, and the pair is back in the putaway queue.
    expect((await partnerView.listPartnerSales(w.db, w.partner.id)).items).toHaveLength(0);
    expect(await count(w.db, `"WarehousePutawayTask" WHERE "unitId" = $1 AND "status" IN ('PENDING','RESERVED')`, unit.id)).toBe(1);
    // Returning twice is refused (the pair is not out any more).
    await expectCode(sales.returnUnitToStock(w.db, { opKey: op("rt"), unitId: unit.id, locationId: w.cart.id, kind: "CUSTOMER_RETURN" }, w.ctx), "UNIT_STATE_CONFLICT");

    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
    const again = await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: unit.id, ...LINE("8002"), allowStorageOnly: true }, w.ctx);
    expect(again.status).toBe("SHIPPED");
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'SHIPPED'`, unit.id)).toBe(2);
  });

  it("a damaged return goes to quarantine with its description and is never proposed for a sale", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: unit.id, ...LINE("9001"), allowStorageOnly: true }, w.ctx);
    await expectCode(
      sales.returnUnitToStock(w.db, { opKey: op("rt"), unitId: unit.id, locationId: w.quarantine.id, kind: "CUSTOMER_RETURN", qcState: "QUARANTINE" }, w.ctx),
      "INVALID_INPUT"
    );
    await sales.returnUnitToStock(
      w.db,
      { opKey: op("rt"), unitId: unit.id, locationId: w.quarantine.id, kind: "CUSTOMER_RETURN", qcState: "QUARANTINE", condition: "USED", note: "Portée, semelle sale" },
      w.ctx
    );
    const now = await units.getUnitSummary(w.db, unit.id);
    expect(now).toMatchObject({ presence: "PRESENT", qcState: "QUARANTINE", saleState: "BLOCKED", condition: "USED" });
    const candidates = await sales.listSaleCandidates(w.db, [item.gtin as string], { allowStorageOnly: true });
    expect(candidates[0].blockers).toContain("paire en quarantaine");
  });

  it("only a sold pair can come back through a return", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    await expectCode(sales.returnUnitToStock(w.db, { opKey: op("rt"), unitId: unit.id, locationId: w.cart.id, kind: "CUSTOMER_RETURN" }, w.ctx), "UNIT_STATE_CONFLICT");
    await units.markUnitOut(w.db, { opKey: op("out"), unitId: unit.id, outReason: "WITHDRAWN", reason: "Repris par le déposant" }, admin);
    await expectCode(sales.returnUnitToStock(w.db, { opKey: op("rt"), unitId: unit.id, locationId: w.cart.id, kind: "CUSTOMER_RETURN" }, w.ctx), "UNIT_STATE_CONFLICT");
  });

  it("two stations cannot reserve the same pair for two orders", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const results = await Promise.allSettled([
      sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("A1"), allowStorageOnly: true }, w.ctx),
      sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, ...LINE("A2"), allowStorageOnly: true }, w.ctx2),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, unit.id)).toBe(1);
  });

  it("names the channel the way a depositor reads it", () => {
    expect(sales.saleChannelLabel("galaxus_warehouse")).toBe("Galaxus");
    expect(sales.saleChannelLabel("SHOPIFY")).toBe("Shopify");
    expect(sales.saleChannelLabel("decathlon")).toBe("Decathlon");
    expect(sales.saleChannelLabel("x")).toBe("Canal");
  });
});
