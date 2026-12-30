import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { autoReserveOpenLines } from "../autoReserve";
import * as partnerView from "../partnerView";
import * as pricing from "../pricing";
import * as putaway from "../putaway";
import * as saleLines from "../saleLines";
import * as sales from "../sales";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, makeItem, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);

/** One pair received, controlled and put away; a depositor's pair unless `own`. */
async function shelved(w: World, itemId: string, level: number, own: boolean, price: number | null) {
  const batch = await makeReceivingBatch(w, own ? { flow: "OWN_STOCK", ownerKind: "OWN", ownerPartnerId: null } : {});
  const { unit } = await receiveOne(w, batch.id, itemId);
  await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: unit.id, qcState: "PASSED" }, w.ctx);
  await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: unit.id, toLocationId: w.levels[level].id, reason: "Rangement test" }, w.ctx);
  if (price != null) await pricing.setUnitPrice(w.db, { opKey: op("pr"), unitId: unit.id, publicPrice: price }, admin);
  return unit;
}

function fakeSource() {
  const state = { open: [] as saleLines.SaleLineInput[], fates: [] as saleLines.LineFate[] };
  saleLines.setSaleLineSource({ listOpen: async () => state.open, resolveFates: async () => state.fates });
  return state;
}

const newChannel = () => `T${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
const line = (channel: string, n: string, gtin: string): saleLines.SaleLineInput => ({
  channel,
  orderRef: `#${n}`,
  orderKey: `order-${n}`,
  lineRef: `line-${n}`,
  gtin,
  productName: "Paire de test",
  sizeLabel: "42",
  customerName: "Client Test",
  express: false,
  orderDate: "2026-12-25T09:00:00.000Z",
  openQuantity: 1,
});

const dbNow = async (w: World) => (await w.db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`)[0].now;
const active = async (w: World, channel: string, lineRef: string) =>
  w.db.$queryRaw<{ id: string; unitId: string; terms: any }[]>`
    SELECT "id", "unitId", "terms" FROM "WarehouseSaleAllocation" WHERE "channel" = ${channel} AND "lineRef" = ${lineRef} AND "status" = 'ACTIVE'`;

/** The sync then the reservation pass, the way the worker loop runs them. */
async function pass(w: World) {
  const seenSince = await dbNow(w);
  await saleLines.syncSaleLines(w.db);
  return autoReserveOpenLines(w.db, { seenSince });
}

d("auto-reserve — an order line takes its pair the moment it arrives", () => {
  beforeEach(() => {
    process.env.WAREHOUSE_SALES_LINK_ENABLED = "true";
  });
  afterAll(async () => {
    saleLines.setSaleLineSource(null);
    delete process.env.WAREHOUSE_SALES_LINK_ENABLED;
    await closeTestDb();
  });

  it("gives the order the cheapest pair, a depositor's here, and the depositor sees it sold in preparation", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    await shelved(w, item.id, 0, true, 155.94);
    const theirs = await shelved(w, item.id, 1, false, 88.89);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "1001", item.gtin as string)];

    const r = await pass(w);
    expect(r.problems.filter((p) => p.channel === ch)).toEqual([]);
    const [a] = await active(w, ch, "line-1001");
    expect(a.unitId).toBe(theirs.id);
    expect(a.terms).toMatchObject({ auto: true, ownerKind: "PARTNER", priceChf: 88.89 });

    const sold = await partnerView.listPartnerSales(w.db, w.partner.id);
    expect(sold.items.find((s) => s.id === theirs.id)).toMatchObject({ pending: true });

    // A second pass changes nothing.
    await pass(w);
    expect(await active(w, ch, "line-1001")).toHaveLength(1);
  });

  it("reserves a line whose reference holds slashes (a channel global id)", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const p = await shelved(w, item.id, 0, true, 100);
    const src = fakeSource();
    const ch = newChannel();
    const ref = `gid://store/LineItem/${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    src.open = [{ ...line(ch, "7001", item.gtin as string), lineRef: ref }];
    const r = await pass(w);
    expect(r.problems.filter((x) => x.channel === ch)).toEqual([]);
    const [a] = await active(w, ch, ref);
    expect(a.unitId).toBe(p.id);
  });

  it("a depositor's pair with no price loses to our own pair", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const mine = await shelved(w, item.id, 0, true, 360);
    await shelved(w, item.id, 1, false, null);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "2001", item.gtin as string)];

    await pass(w);
    const [a] = await active(w, ch, "line-2001");
    expect(a.unitId).toBe(mine.id);
  });

  it("two lines of the same article take two different pairs, cheapest first", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const cheap = await shelved(w, item.id, 0, false, 80);
    const dear = await shelved(w, item.id, 1, true, 120);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "3001", item.gtin as string), line(ch, "3002", item.gtin as string)];

    await pass(w);
    const got = [...(await active(w, ch, "line-3001")), ...(await active(w, ch, "line-3002"))].map((a) => a.unitId).sort();
    expect(got).toEqual([cheap.id, dear.id].sort());
  });

  it("leaves alone a line the channel no longer reports as open", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    await shelved(w, item.id, 0, true, 100);
    const ch = newChannel();
    const src = fakeSource();
    src.open = [line(ch, "4001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    // The line stays OPEN in the table but this pass did not see it.
    src.open = [];
    const seenSince = await dbNow(w);
    await autoReserveOpenLines(w.db, { seenSince });
    expect(await active(w, ch, "line-4001")).toHaveLength(0);
  });

  it("a cancelled order frees its pair unless a person already handled it", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const p1 = await shelved(w, item.id, 0, true, 100);
    const p2 = await shelved(w, item.id, 1, true, 100);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "5001", item.gtin as string), line(ch, "5002", item.gtin as string)];
    await pass(w);
    const [a1] = await active(w, ch, "line-5001");
    const [a2] = await active(w, ch, "line-5002");
    expect([a1.unitId, a2.unitId].sort()).toEqual([p1.id, p2.id].sort());

    // Someone picked the second pair up: it moved to the cart.
    await putaway.relocateUnit(w.db, { opKey: op("mv"), unitId: a2.unitId, toLocationId: w.cart.id, reason: "Prélevée" }, w.ctx);

    // Both orders are cancelled.
    src.open = [];
    src.fates = [
      { channel: ch, lineRef: "line-5001", fate: "CANCELLED" },
      { channel: ch, lineRef: "line-5002", fate: "CANCELLED" },
    ];
    const r = await pass(w);
    expect(await active(w, ch, "line-5001")).toHaveLength(0);
    expect(await active(w, ch, "line-5002")).toHaveLength(1);
    expect(r.released).toBeGreaterThanOrEqual(1);
    expect((await units.getUnitSummary(w.db, a1.unitId)).presence).toBe("PRESENT");
  });

  it("a pair a person gave back is not forced on the line again: the line takes the next pair", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const cheap = await shelved(w, item.id, 0, true, 80);
    const next = await shelved(w, item.id, 1, true, 120);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "5501", item.gtin as string)];
    await pass(w);
    const [first] = await active(w, ch, "line-5501");
    const other = first.unitId === cheap.id ? next.id : cheap.id;
    await sales.releaseReservation(w.db, { opKey: op("rl"), allocationId: first.id, reason: "Boîte abîmée, prendre l'autre" }, w.ctx);
    await pass(w);
    expect((await active(w, ch, "line-5501")).map((a) => a.unitId)).toEqual([other]);
  });

  it("never releases a reservation a person made", async () => {
    const w = await makeWorld();
    const item = await makeItem(w.db);
    const p = await shelved(w, item.id, 0, true, 100);
    const src = fakeSource();
    const ch = newChannel();
    src.open = [line(ch, "6001", item.gtin as string)];
    await saleLines.syncSaleLines(w.db);
    await sales.reserveUnitForLine(w.db, { opKey: op("rs"), unitId: p.id, channel: ch, orderRef: "#6001", lineRef: "line-6001", allowStorageOnly: true }, w.ctx);

    src.open = [];
    src.fates = [{ channel: ch, lineRef: "line-6001", fate: "CANCELLED" }];
    await pass(w);
    expect(await active(w, ch, "line-6001")).toHaveLength(1);
  });
});
