import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as putaway from "../putaway";
import * as saleLines from "../saleLines";
import * as sales from "../sales";
import * as units from "../units";
import { HAS_DB, closeTestDb, count, expectCode, makeItem, makeReceivingBatch, makeWorld, op, randomGtin, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);

/** One pair received, controlled and put away on a level. */
async function shelved(w: World, itemId: string, level = 0) {
  const batch = await makeReceivingBatch(w);
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[level].id, reason: "Rangement test" }, w.ctx);
  return unit;
}

/** A source the test drives by hand: what is open, and what became of the rest. */
function fakeSource() {
  const state = { open: [] as saleLines.SaleLineInput[], fates: [] as saleLines.LineFate[], asked: [] as string[], gone: null as Record<string, number> | null };
  saleLines.setSaleLineSource({
    listOpen: async () => state.open,
    resolveFates: async (lines) => {
      state.asked = lines.map((l) => l.id);
      return state.fates;
    },
    // Units of a line that really left (lineRef → count); a line not named is unknown to the source.
    goneUnits: async (lines) => lines.filter((l) => state.gone && l.lineRef in state.gone).map((l) => ({ ...l, gone: state.gone![l.lineRef] })),
  });
  return state;
}

// The database is shared with the other suites: every test works on its own channel code.
const newChannel = () => `T${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
const line = (channel: string, n: string, gtin: string | null, patch: Partial<saleLines.SaleLineInput> = {}): saleLines.SaleLineInput => ({
  channel,
  orderRef: `#${n}`,
  orderKey: `order-${n}`,
  lineRef: `line-${n}`,
  gtin,
  productName: "Paire de test",
  sizeLabel: "42",
  customerName: "Client Test",
  express: false,
  orderDate: "2026-12-01T10:00:00.000Z",
  openQuantity: 1,
  ...patch,
});
const mine = (board: saleLines.SaleBoard, channel: string) => ({
  toPrepare: board.toPrepare.filter((l) => l.channel === channel),
  toName: board.toName.filter((l) => l.channel === channel),
  toPutBack: board.toPutBack.filter((l) => l.channel === channel),
  elsewhere: board.elsewhere.filter((l) => l.channel === channel),
  dismissed: board.dismissed.filter((l) => l.channel === channel),
});
const unitState = async (w: World, id: string) =>
  (await w.db.$queryRaw<{ presence: string; outReason: string | null; currentLocationId: string | null; saleState: string }[]>`
    SELECT "presence", "outReason", "currentLocationId", "saleState" FROM "WarehouseUnit" WHERE "id" = ${id}`)[0];

d("sale lines — the order lines the stock must serve", () => {
  beforeEach(() => {
    process.env.WAREHOUSE_SALES_LINK_ENABLED = "true";
  });
  afterAll(async () => {
    saleLines.setSaleLineSource(null);
    delete process.env.WAREHOUSE_SALES_LINK_ENABLED;
    await closeTestDb();
  });

  it("does nothing while the link is off", async () => {
    const w = await makeWorld();
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "0001", randomGtin())];
    process.env.WAREHOUSE_SALES_LINK_ENABLED = "false";
    const r = await saleLines.syncSaleLines(w.db);
    expect(r.enabled).toBe(false);
    expect((await saleLines.getSaleBoard(w.db)).enabled).toBe(false);
    await expectCode(saleLines.getSaleLine(w.db, ch, "line-0001"), "NOT_FOUND");
  });

  it("shows where the pair is, and sets apart a line the labelled stock cannot serve", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "1001", item.gtin as string), line(ch, "1002", randomGtin())];
    const r = await saleLines.syncSaleLines(w.db);
    expect(r.enabled).toBe(true);
    const board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPrepare.map((l) => l.orderRef)).toEqual(["#1001"]);
    expect(board.toPrepare[0].missing).toBe(1);
    expect(board.toPrepare[0].candidates.map((c) => c.unitId)).toEqual([unit.id]);
    expect(board.toPrepare[0].candidates[0].locationCode).toBe(w.levels[0].code);
    expect(board.elsewhere.map((l) => l.orderRef)).toEqual(["#1002"]);
  });

  it("never concludes from an absence; a shipped line lets its reserved pair leave, once", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "2001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, channel: ch, orderRef: "#2001", lineRef: "line-2001", allowStorageOnly: true }, w.ctx);
    expect(mine(await saleLines.getSaleBoard(w.db), ch).toPrepare[0].missing).toBe(0);

    // The line is no longer listed and the source has no answer: it stays open, the pair stays reserved.
    src.open = [];
    await saleLines.syncSaleLines(w.db);
    expect(src.asked).toContain(`${ch}:line-2001`);
    expect((await saleLines.getSaleLine(w.db, ch, "line-2001")).state).toBe("OPEN");
    expect((await unitState(w, unit.id)).presence).toBe("PRESENT");

    src.fates = [{ channel: ch, lineRef: "line-2001", fate: "SHIPPED", note: "Colis parti" }];
    const r = await saleLines.syncSaleLines(w.db);
    expect(r.closed).toBeGreaterThanOrEqual(1);
    expect(await unitState(w, unit.id)).toMatchObject({ presence: "OUT", outReason: "SOLD", currentLocationId: null });
    const board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPrepare).toEqual([]);
    expect(board.toName).toEqual([]);

    // A second pass changes nothing.
    const before = (await units.getUnitDetail(w.db, unit.id)).movements.length;
    await saleLines.syncSaleLines(w.db);
    expect((await units.getUnitDetail(w.db, unit.id)).movements.length).toBe(before);
  });

  it("a line sent in two parcels: each pair leaves with its own, never more pairs than what left", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const [a, b] = [await shelved(w, item.id), await shelved(w, item.id)];
    const ch = newChannel();
    const src = fakeSource();
    src.open = [{ ...line(ch, "2101", item.gtin as string), openQuantity: 2 }];
    await saleLines.syncSaleLines(w.db);
    const reserve = async (id: string) => (await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: id, channel: ch, orderRef: "#2101", lineRef: "line-2101", allowStorageOnly: true }, w.ctx)).allocationId;
    const [ra, rb] = [await reserve(a.id), await reserve(b.id)];
    const both = [ra, rb].map((allocationId) => ({ allocationId, channel: ch, lineRef: "line-2101", gone: 1 }));
    expect((await saleLines.settleLeftPairs(w.db, both)).shipped).toBe(1);
    expect((await unitState(w, a.id)).presence).toBe("OUT");
    expect((await unitState(w, b.id)).presence).toBe("PRESENT");
    expect((await saleLines.settleLeftPairs(w.db, both)).shipped).toBe(0);
    expect((await saleLines.settleLeftPairs(w.db, both.map((p) => ({ ...p, gone: 2 })))).shipped).toBe(1);
    expect((await unitState(w, b.id)).presence).toBe("OUT");
  });

  it("asks which pair left when a parcel went without one, and lets a wrong answer be undone", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id, 1);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "3001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-3001", fate: "SHIPPED" }];
    await saleLines.syncSaleLines(w.db);

    let board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toName.map((l) => l.orderRef)).toEqual(["#3001"]);
    expect(board.toName[0].missing).toBe(1);
    expect(board.toName[0].candidates.map((c) => c.unitId)).toEqual([unit.id]);

    const shipped = await sales.shipUnitForLine(w.db, { opKey: op("sd"), unitId: unit.id, channel: ch, orderRef: "#3001", lineRef: "line-3001", allowStorageOnly: true }, w.ctx);
    expect((await unitState(w, unit.id)).presence).toBe("OUT");
    expect(mine(await saleLines.getSaleBoard(w.db), ch).toName).toEqual([]);

    // Wrong pair: it goes back to its address, with the state it had, and the line asks again.
    await expectCode(sales.cancelShipment(w.db, { opKey: op("cs"), allocationId: shipped.allocationId, reason: "" }, w.ctx), "INVALID_INPUT");
    const undone = await sales.cancelShipment(w.db, { opKey: op("cs"), allocationId: shipped.allocationId, reason: "Mauvaise paire scannée" }, w.ctx);
    expect(undone.locationId).toBe(w.levels[1].id);
    expect(await unitState(w, unit.id)).toMatchObject({ presence: "PRESENT", outReason: null, currentLocationId: w.levels[1].id, saleState: "STORAGE_ONLY" });
    board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toName.map((l) => l.orderRef)).toEqual(["#3001"]);
    // An exit is undone once.
    await expectCode(sales.cancelShipment(w.db, { opKey: op("cs"), allocationId: shipped.allocationId, reason: "Encore" }, w.ctx), "UNIT_STATE_CONFLICT");
    // The automatic pass does not take the pair out again.
    await saleLines.syncSaleLines(w.db);
    expect((await unitState(w, unit.id)).presence).toBe("PRESENT");
  });

  it("a cancelled order keeps its reserved pair until a person puts it back", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "4001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    const r = await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, channel: ch, orderRef: "#4001", lineRef: "line-4001", allowStorageOnly: true }, w.ctx);
    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-4001", fate: "CANCELLED", note: "Commande annulée" }];
    await saleLines.syncSaleLines(w.db);

    let board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPutBack.map((l) => l.orderRef)).toEqual(["#4001"]);
    expect(board.toPutBack[0].stateNote).toBe("Commande annulée");
    expect((await unitState(w, unit.id)).presence).toBe("PRESENT");

    await sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: r.allocationId, reason: "Commande annulée, paire remise en place" }, w.ctx);
    board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPutBack).toEqual([]);
    expect(await unitState(w, unit.id)).toMatchObject({ presence: "PRESENT", currentLocationId: w.levels[0].id });
    // The pair is free again for another line.
    expect((await sales.listSaleCandidates(w.db, [item.gtin as string], { allowStorageOnly: true })).map((c) => c.unitId)).toEqual([unit.id]);
  });

  it("a line put aside asks nothing more, and can be brought back", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    await shelved(w, item.id);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "5001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    await expectCode(saleLines.dismissLine(w.db, { channel: ch, lineRef: "line-5001", reason: "" }), "INVALID_INPUT");
    await saleLines.dismissLine(w.db, { channel: ch, lineRef: "line-5001", reason: "Servie depuis le magasin" });
    let board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPrepare).toEqual([]);
    expect(board.dismissed.map((l) => l.dismissReason)).toEqual(["Servie depuis le magasin"]);
    // Seeing the line again does not undo the person's decision.
    await saleLines.syncSaleLines(w.db);
    expect(mine(await saleLines.getSaleBoard(w.db), ch).toPrepare).toEqual([]);
    await saleLines.restoreLine(w.db, { channel: ch, lineRef: "line-5001" });
    board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPrepare.map((l) => l.orderRef)).toEqual(["#5001"]);
    expect(board.dismissed).toEqual([]);
  });

  it("a closed line that is listed again is open again, and counts what already left", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const first = await shelved(w, item.id, 0);
    const second = await shelved(w, item.id, 1);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "6001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: first.id, channel: ch, orderRef: "#6001", lineRef: "line-6001", allowStorageOnly: true }, w.ctx);
    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-6001", fate: "SHIPPED" }];
    await saleLines.syncSaleLines(w.db);
    expect((await unitState(w, first.id)).presence).toBe("OUT");

    // The same line asks for one more unit (second parcel).
    src.open = [line(ch, "6001", item.gtin as string)];
    src.fates = [];
    await saleLines.syncSaleLines(w.db);
    const reopened = await saleLines.getSaleLine(w.db, ch, "line-6001");
    expect(reopened).toMatchObject({ state: "OPEN", quantity: 2, openQuantity: 1, closedAt: null });
    const board = mine(await saleLines.getSaleBoard(w.db), ch);
    expect(board.toPrepare[0].missing).toBe(1);
    expect(board.toPrepare[0].candidates.map((c) => c.unitId)).toEqual([second.id]);
    expect(board.toPrepare[0].shipped.map((a) => a.unitId)).toEqual([first.id]);
  });

  it("a line of two with one unit cancelled sends ONE pair out: the one a person took; the other goes back on sale", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const first = await shelved(w, item.id, 0);
    const second = await shelved(w, item.id, 1);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "7201", item.gtin as string, { openQuantity: 2 })];
    await saleLines.syncSaleLines(w.db);
    // Both reserved by the automatic pass; a person then takes the SECOND one for the parcel.
    const auto = { channel: ch, orderRef: "#7201", lineRef: "line-7201", allowStorageOnly: true, terms: { auto: true } };
    await sales.reserveUnitForLine(w.db, { opKey: `${sales.AUTO_RESERVE_PREFIX}${randomUUID()}`, unitId: first.id, ...auto }, w.ctx);
    await sales.reserveUnitForLine(w.db, { opKey: `${sales.AUTO_RESERVE_PREFIX}${randomUUID()}`, unitId: second.id, ...auto }, w.ctx);
    await sales.reserveUnitForLine(w.db, { opKey: op("pk"), unitId: second.id, channel: ch, orderRef: "#7201", lineRef: "line-7201", allowStorageOnly: true }, w.ctx);
    // The customer cancels one unit; the parcel leaves with the other.
    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-7201", fate: "SHIPPED", note: "Expédition confirmée au canal" }];
    src.gone = { "line-7201": 1 };
    const r = await saleLines.syncSaleLines(w.db);
    expect(r.problems.filter((p) => p.channel === ch)).toEqual([]);
    expect((await unitState(w, second.id)).presence).toBe("OUT");
    expect(await unitState(w, first.id)).toMatchObject({ presence: "PRESENT", currentLocationId: w.levels[0].id });
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, first.id)).toBe(0);
    // A second pass changes nothing.
    await saleLines.syncSaleLines(w.db);
    expect((await unitState(w, first.id)).presence).toBe("PRESENT");
  });

  it("past the units that left, a pair reserved by a person stays reserved for a person to decide; unknown counts change nothing", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const a = await shelved(w, item.id, 0);
    const b = await shelved(w, item.id, 1);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "7301", item.gtin as string, { openQuantity: 2 }), line(ch, "7302", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    const mineLine = { channel: ch, orderRef: "#7301", lineRef: "line-7301", allowStorageOnly: true };
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: a.id, ...mineLine }, w.ctx);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: b.id, ...mineLine }, w.ctx);
    src.open = [line(ch, "7302", item.gtin as string)];
    src.fates = [{ channel: ch, lineRef: "line-7301", fate: "SHIPPED", note: "Expédition confirmée au canal" }];
    src.gone = { "line-7301": 1 };
    const r = await saleLines.syncSaleLines(w.db);
    expect(r.problems.filter((p) => p.channel === ch).map((p) => p.code)).toEqual(["SURPLUS_RESERVATION"]);
    expect([(await unitState(w, a.id)).presence, (await unitState(w, b.id)).presence].sort()).toEqual(["OUT", "PRESENT"]);
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "lineRef" = 'line-7301' AND "channel" = $1 AND "status" = 'ACTIVE'`, ch)).toBe(1);
    // The source cannot count the line any more: as before, the reserved pair of a shipped line leaves.
    src.gone = null;
    await saleLines.syncSaleLines(w.db);
    expect([(await unitState(w, a.id)).presence, (await unitState(w, b.id)).presence]).toEqual(["OUT", "OUT"]);
  });

  it("a reserved pair declared missing no longer holds its line: nothing is forced out when the parcel leaves", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const unit = await shelved(w, item.id);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "7001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: unit.id, channel: ch, orderRef: "#7001", lineRef: "line-7001", allowStorageOnly: true }, w.ctx);
    await units.markUnitMissing(w.db, { opKey: op("ms"), unitId: unit.id, reason: "Introuvable au rayon" }, w.ctx);
    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-7001", fate: "SHIPPED" }];
    const r = await saleLines.syncSaleLines(w.db);
    // The reservation was given back with the declaration: the parcel left with another pair, nothing to settle here.
    expect(r.problems.filter((p) => p.channel === ch)).toEqual([]);
    expect((await unitState(w, unit.id)).presence).toBe("MISSING");
    expect(await count(w.db, `"WarehouseSaleAllocation" WHERE "unitId" = $1 AND "status" = 'ACTIVE'`, unit.id)).toBe(0);
    // No pair of the model is left in the stock: nothing to name either.
    expect(mine(await saleLines.getSaleBoard(w.db), ch).toName).toEqual([]);
  });
});
