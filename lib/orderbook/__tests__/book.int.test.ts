import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { applyObservations, cancelUnitSupply, findUnitsByCode, historyOf, listOpenUnits, RelinkConflict, relinkUnitSupply, searchUnits, setUnitState, setUnitSupply } from "../book";
import { NO_SUPPLY, type UnitObservation } from "../types";

/** The book on a real database (throw-away test database only). */
const TEST_URL = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
const HAS_DB = /@(127\.0\.0\.1|localhost)[:/]/.test(TEST_URL);
const db = HAS_DB ? new PrismaClient({ datasources: { db: { url: TEST_URL } } }) : null;

describe.skipIf(!HAS_DB)("the order book", () => {
  const run = randomUUID().slice(0, 8);
  const ref = `#T${run}`;
  const lineRef = `T-${run}-L1`;

  const observe = (unitIndex: number, patch: Partial<UnitObservation> = {}): UnitObservation => ({
    channel: "SHOPIFY",
    orderRef: ref,
    orderKey: `T-${run}-O1`,
    channelOrderId: `9${run.replace(/\D/g, "")}1`,
    lineRef,
    unitIndex,
    productName: "Modèle",
    sizeLabel: "EU 42",
    gtin: "0195866123456",
    sku: null,
    imageUrl: null,
    customerName: "Client",
    countryCode: "CH",
    express: false,
    orderedAt: new Date("2026-12-05T10:00:00Z"),
    channelState: "OPEN",
    channelNote: null,
    outTracking: null,
    supply: NO_SUPPLY,
    ...patch,
  });

  afterAll(async () => {
    if (!db) return;
    await db.orderBookUnit.deleteMany({ where: { lineRef: { startsWith: `T-${run}` } } });
    await db.$disconnect();
  });

  it("creates what it sees once, and writes nothing the second time", async () => {
    const first = await applyObservations(db!, [observe(0), observe(1)]);
    expect(first).toMatchObject({ observed: 2, created: 2, updated: 0 });
    const again = await applyObservations(db!, [observe(0), observe(1)]);
    expect(again).toMatchObject({ created: 0, updated: 0, closed: 0 });
    const units = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    expect(units.map((u) => [u.unitIndex, u.state, u.events.length])).toEqual([
      [0, "ORDERED", 1],
      [1, "ORDERED", 1],
    ]);
    expect((await listOpenUnits(db!)).some((u) => u.lineRef === lineRef)).toBe(true);
  });

  it("follows the purchase, keeps the facts as events and registers the new codes", async () => {
    const bought = observe(0, { supply: { stage: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: `03-${run}`, tracking: `1Z${run}`, eta: null, purchasedAt: new Date() } });
    expect(await applyObservations(db!, [bought, observe(1)])).toMatchObject({ updated: 1 });
    const [u0] = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    expect(u0).toMatchObject({ state: "IN_TRANSIT", tracking: `1Z${run}`, supplierRef: `03-${run}` });
    expect([...u0.events.map((e) => e.kind)].sort()).toEqual(["FACT", "FACT", "FACT", "STATE", "STATE"]);
    expect((await findUnitsByCode(db!, `1Z${run}`)).map((h) => [h.kind, h.unit.unitIndex])).toEqual([["TRACKING", 0]]);
    expect((await findUnitsByCode(db!, `03-${run.toLowerCase()}`))).toHaveLength(1);
    expect((await findUnitsByCode(db!, ref.slice(1)))).toHaveLength(2);
    expect((await findUnitsByCode(db!, `9${run.replace(/\D/g, "")}1`))).toHaveLength(2);
    // Free search: start of the model name plus the size, the customer, the purchase reference.
    // Every word must match: a right name with a wrong word finds nothing.
    expect((await searchUnits(db!, "modèle zzzzqqqq")).length).toBe(0);
    const byName = await searchUnits(db!, "Modèle EU 42");
    expect(byName.filter((u) => u.lineRef === lineRef)).toHaveLength(2);
    expect((await searchUnits(db!, `03-${run}`)).map((u) => u.unitIndex)).toEqual([0]);
    expect((await searchUnits(db!, "x"))).toEqual([]);
  });

  it("never lets the channel undo a scan, writes a repeated warning once, and reopens on the channel's word", async () => {
    const [u0] = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    await setUnitState(db!, { unitId: u0.id, state: "PICKED", source: "SCAN", actor: "test" });
    // The channel still sees the purchase in transit: the pick stands.
    await applyObservations(db!, [observe(0, { supply: { stage: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: `03-${run}`, tracking: `1Z${run}`, eta: null, purchasedAt: null } })]);
    expect((await historyOf(db!, { unitId: u0.id }))[0]).toMatchObject({ state: "PICKED", stateSource: "SCAN" });
    // The channel confirms the shipment: the unit closes.
    await applyObservations(db!, [observe(0, { channelState: "CONFIRMED", outTracking: `99.${run}` })]);
    let [h] = await historyOf(db!, { unitId: u0.id });
    expect(h).toMatchObject({ state: "CONFIRMED", stateSource: "CHANNEL", outTracking: `99.${run}` });
    expect(h.closedAt).not.toBeNull();
    expect((await findUnitsByCode(db!, `99.${run}`)).map((x) => x.kind)).toEqual(["OUT_TRACKING"]);
    // A cancellation after that is a return: one note, however often the channel repeats it.
    await applyObservations(db!, [observe(0, { channelState: "CANCELLED" })]);
    await applyObservations(db!, [observe(0, { channelState: "CANCELLED" })]);
    [h] = await historyOf(db!, { unitId: u0.id });
    expect(h.state).toBe("CONFIRMED");
    expect(h.note).toContain("retour");
    expect(h.events.filter((e) => e.kind === "NOTE")).toHaveLength(1);
    // The second unit is cancelled, then the channel shows it open again.
    const [, u1] = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    expect(await applyObservations(db!, [observe(1, { channelState: "CANCELLED", channelNote: "Article retiré de la commande." })])).toMatchObject({ closed: 1 });
    expect(await applyObservations(db!, [observe(1)])).toMatchObject({ reopened: 1 });
    const [h1] = await historyOf(db!, { unitId: u1.id });
    expect(h1).toMatchObject({ state: "ORDERED", closedAt: null });
    expect(h1.events.map((e) => e.toState)).toEqual(["ORDERED", "CANCELLED", "ORDERED"]);
    expect(h1.events.at(-1)?.note).toContain("Rouverte");
  });

  it("keeps a purchase a person entered while the channel knows of none, and lets the channel take over when it knows", async () => {
    const [, u1] = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    expect(u1.state).toBe("ORDERED");
    // Bought elsewhere, by hand: no parcel number yet.
    await setUnitSupply(db!, { unitId: u1.id, source: "OPERATOR", actor: "logistics", supplierName: "Zalando", supplierRef: `Z-${run}`, purchasedAt: new Date(), note: "Pas sur StockX." });
    let [h] = await historyOf(db!, { unitId: u1.id });
    expect(h).toMatchObject({ state: "BOUGHT", stateSource: "OPERATOR", supplySource: "OPERATOR", supplierName: "Zalando", supplierRef: `Z-${run}`, tracking: null });
    expect(h.events.at(-1)).toMatchObject({ kind: "STATE", toState: "BOUGHT", source: "OPERATOR", actor: "logistics", note: "Pas sur StockX." });
    expect((await findUnitsByCode(db!, `z-${run}`)).map((x) => x.unit.unitIndex)).toEqual([1]);
    // The channel still says "ordered, nothing bought": the purchase and the state stand, nothing is written.
    expect(await applyObservations(db!, [observe(1)])).toMatchObject({ updated: 0 });
    [h] = await historyOf(db!, { unitId: u1.id });
    expect(h).toMatchObject({ state: "BOUGHT", supplierName: "Zalando", supplySource: "OPERATOR" });
    // The mailbox finds the parcel number: in transit, with a FACT that says where it came from.
    await setUnitSupply(db!, { unitId: u1.id, source: "MAIL", actor: null, tracking: `1ZMAIL${run}`, eta: new Date("2026-12-12T00:00:00Z") });
    [h] = await historyOf(db!, { unitId: u1.id });
    expect(h).toMatchObject({ state: "IN_TRANSIT", stateSource: "SYSTEM", supplySource: "MAIL", tracking: `1ZMAIL${run}`, supplierName: "Zalando" });
    expect(h.events.filter((e) => e.kind === "FACT").at(-1)).toMatchObject({ source: "SYSTEM", note: `Suivi fournisseur 1ZMAIL${run}.` });
    expect((await findUnitsByCode(db!, `1ZMAIL${run}`)).map((x) => x.kind)).toEqual(["TRACKING"]);
    expect(await applyObservations(db!, [observe(1)])).toMatchObject({ updated: 0 });
    expect((await historyOf(db!, { unitId: u1.id }))[0].state).toBe("IN_TRANSIT");
    // The channel now knows a purchase of its own: its facts take over.
    await applyObservations(db!, [observe(1, { supply: { stage: "BOUGHT", supplierName: "STOCKX", supplierRef: `04-${run}`, tracking: null, eta: null, purchasedAt: null } })]);
    [h] = await historyOf(db!, { unitId: u1.id });
    expect(h).toMatchObject({ supplierName: "STOCKX", supplierRef: `04-${run}`, tracking: null, supplySource: null });
    // A unit already further along keeps its state when a person adds the purchase.
    const [u0] = await historyOf(db!, { channel: "SHOPIFY", lineRef });
    await setUnitSupply(db!, { unitId: u0.id, source: "OPERATOR", actor: "admin", supplierName: "Magasin" });
    expect((await historyOf(db!, { unitId: u0.id }))[0]).toMatchObject({ state: "CONFIRMED", supplierName: "Magasin", supplySource: "OPERATOR" });
  });
});

describe.skipIf(!HAS_DB)("a purchase the channel cannot know of", () => {
  const run = randomUUID().slice(0, 8).toUpperCase();
  const seen = (unitIndex: number): UnitObservation => ({ channel: "GALAXUS_WAREHOUSE", orderRef: `G${run}`, orderKey: `G${run}`, channelOrderId: null, lineRef: `G-${run}`, unitIndex, productName: "Modèle", sizeLabel: null, gtin: null, sku: null, imageUrl: null, customerName: null, countryCode: "CH", express: false, orderedAt: new Date("2026-12-01T00:00:00Z"), channelState: "OPEN", channelNote: null, outTracking: null, supply: NO_SUPPLY }) as UnitObservation;
  const unit = async (i: number) => (await historyOf(db!, { channel: "GALAXUS_WAREHOUSE", lineRef: `G-${run}` }))[i];

  // 2026-12-28: the first purchase of the GOAT buyer lost its supplier and its number 40 seconds later.
  it("bought on GOAT: the next channel reading keeps the supplier and the number", async () => {
    await applyObservations(db!, [seen(0), seen(1)]);
    await setUnitSupply(db!, { unitId: (await unit(0)).id, source: "GOAT", actor: "acheteur GOAT", supplierName: "GOAT", supplierRef: `77${run}`, purchasedAt: new Date() });
    await applyObservations(db!, [seen(0), seen(1)]);
    expect(await unit(0)).toMatchObject({ state: "BOUGHT", supplySource: "GOAT", supplierName: "GOAT", supplierRef: `77${run}` });
  });

  it("StockX cancelled, bought again elsewhere: the channel repeating the cancelled number changes nothing", async () => {
    const cancelled = (): UnitObservation => ({ ...seen(2), supply: { stage: "CANCELLED", supplierName: "STOCKX", supplierRef: `05-${run}`, tracking: null, eta: null, purchasedAt: null } });
    await applyObservations(db!, [cancelled()]);
    expect(await unit(2)).toMatchObject({ state: "ORDERED", supplierRef: `05-${run}`, supplyCancelledAt: expect.any(Date) });
    await setUnitSupply(db!, { unitId: (await unit(2)).id, source: "GOAT", actor: "acheteur GOAT", supplierName: "GOAT", supplierRef: `88${run}`, purchasedAt: new Date() });
    await applyObservations(db!, [cancelled()]);
    expect(await unit(2)).toMatchObject({ state: "BOUGHT", supplierName: "GOAT", supplierRef: `88${run}`, supplyCancelledAt: null });
    // GOAT cancels too: to be bought again.
    await cancelUnitSupply(db!, { unitId: (await unit(2)).id, actor: null });
    await applyObservations(db!, [cancelled()]);
    expect(await unit(2)).toMatchObject({ state: "ORDERED", supplyCancelledAt: expect.any(Date) });
  });

  // 2026-12-22: a StockX number typed by hand, forgotten once the StockX account had given its delivery date.
  it("typed by hand, then dated by the account: still a person's purchase", async () => {
    const { id } = await unit(1);
    await setUnitSupply(db!, { unitId: id, source: "OPERATOR", actor: "admin", supplierName: "STOCKX", supplierRef: `03-${run}` });
    await setUnitSupply(db!, { unitId: id, source: "STOCKX", actor: null, eta: new Date("2027-01-08T00:00:00Z") });
    await applyObservations(db!, [seen(0), seen(1)]);
    expect(await unit(1)).toMatchObject({ state: "BOUGHT", supplySource: "OPERATOR", supplierRef: `03-${run}` });
  });
});

describe.skipIf(!HAS_DB)("a person corrects the purchase link of a unit", () => {
  const run = randomUUID().slice(0, 8).toUpperCase();
  const X = `03-X${run}`;
  const W = `03-W${run}`;
  const line = (n: string) => `T-${run}-R${n}`;
  const stockx = (ref: string, tracking: string | null = null) => ({ stage: tracking ? ("IN_TRANSIT" as const) : ("BOUGHT" as const), supplierName: "STOCKX", supplierRef: ref, tracking, eta: null, purchasedAt: new Date("2026-12-06T00:00:00Z") });
  const observe = (n: string, patch: Partial<UnitObservation> = {}): UnitObservation => ({
    channel: "GALAXUS_DIRECT",
    orderRef: `R${n}-${run}`,
    orderKey: `T-${run}-RO${n}`,
    channelOrderId: null,
    lineRef: line(n),
    unitIndex: 0,
    productName: "Modèle",
    sizeLabel: "EU 42",
    gtin: null,
    sku: "STX_1",
    imageUrl: null,
    customerName: "Client",
    countryCode: "CH",
    express: false,
    orderedAt: new Date("2026-12-05T10:00:00Z"),
    channelState: "OPEN",
    channelNote: null,
    outTracking: null,
    supply: NO_SUPPLY,
    ...patch,
  });
  const unitOf = async (n: string) => (await historyOf(db!, { channel: "GALAXUS_DIRECT", lineRef: line(n) }))[0];

  afterAll(async () => {
    if (!db) return;
    await db.orderBookUnit.deleteMany({ where: { lineRef: { startsWith: `T-${run}` } } });
  });

  it("links a purchase the book did not know: bought, found by its number, and the channel's silence does not erase it", async () => {
    await applyObservations(db!, [observe("1")]);
    const a = await unitOf("1");
    const r = await relinkUnitSupply(db!, { unitId: a.id, stockxOrderNumber: X.toLowerCase(), actor: "logistics" });
    expect(r).toMatchObject({ changed: true, released: [], unit: { state: "BOUGHT", stateSource: "OPERATOR", supplierName: "STOCKX", supplierRef: X, supplySource: "RELINK:?" } });
    expect((await findUnitsByCode(db!, X)).map((h) => [h.kind, h.unit.id])).toEqual([["SUPPLIER", a.id]]);
    // Twice the same number: nothing written.
    expect(await relinkUnitSupply(db!, { unitId: a.id, stockxOrderNumber: X, actor: "logistics" })).toMatchObject({ changed: false });
    await applyObservations(db!, [observe("1")]);
    await applyObservations(db!, [observe("1")]);
    const after = await unitOf("1");
    expect(after).toMatchObject({ state: "BOUGHT", supplierRef: X, supplySource: "RELINK:" });
    expect(after.events.filter((e) => e.source === "OPERATOR").map((e) => e.kind)).toEqual(["FACT", "STATE"]);
  });

  it("moves a purchase from the unit the channel gave it to, with its parcel, and holds against the channel repeating itself", async () => {
    // The channel links X's sister purchase W to order 2 (in transit) and nothing to order 3.
    await applyObservations(db!, [observe("2", { supply: stockx(W, `1ZW${run}`) }), observe("3")]);
    const [b, c] = [await unitOf("2"), await unitOf("3")];
    expect(b).toMatchObject({ state: "IN_TRANSIT", supplierRef: W });
    const r = await relinkUnitSupply(db!, { unitId: c.id, stockxOrderNumber: W, actor: "admin" });
    expect(r.unit).toMatchObject({ state: "IN_TRANSIT", supplierRef: W, tracking: `1ZW${run}`, supplySource: "RELINK:?" });
    expect(r.released.map((u) => [u.id, u.state, u.supplierRef, u.tracking])).toEqual([[b.id, "ORDERED", null, null]]);
    // The purchase number and its parcel now find order 3 only.
    expect((await findUnitsByCode(db!, W)).map((h) => h.unit.id)).toEqual([c.id]);
    expect((await findUnitsByCode(db!, `1ZW${run}`)).map((h) => h.unit.id)).toEqual([c.id]);
    // The channel still says "W is order 2's, order 3 has nothing": both corrections stand, pass after pass.
    for (let i = 0; i < 2; i += 1) await applyObservations(db!, [observe("2", { supply: stockx(W, `1ZW${run}`) }), observe("3")]);
    expect(await unitOf("2")).toMatchObject({ state: "ORDERED", supplierRef: null, supplySource: `RELINK:${W}` });
    expect(await unitOf("3")).toMatchObject({ state: "IN_TRANSIT", supplierRef: W, supplySource: "RELINK:" });
    // What the StockX account adds does not undo the correction; "delivered" moves the pair.
    await setUnitSupply(db!, { unitId: c.id, source: "STOCKX", actor: null, deliveredAt: new Date() });
    expect(await unitOf("3")).toMatchObject({ state: "ARRIVED", supplySource: "RELINK:" });
    // The channel's own words about the unit still count: shipped is shipped.
    await applyObservations(db!, [observe("3", { channelState: "CONFIRMED", outTracking: `99.R${run}` })]);
    expect((await unitOf("3")).state).toBe("CONFIRMED");
  });

  it("hands the unit back to the channel when it names a new purchase", async () => {
    const rebuy = `03-N${run}`;
    await applyObservations(db!, [observe("2", { supply: stockx(rebuy) })]);
    expect(await unitOf("2")).toMatchObject({ state: "BOUGHT", supplierRef: rebuy, supplySource: null });
  });

  it("refuses to take a pair that is already in another order's parcel", async () => {
    await applyObservations(db!, [observe("4", { supply: stockx(`03-P${run}`) }), observe("5")]);
    const [d, e] = [await unitOf("4"), await unitOf("5")];
    await setUnitState(db!, { unitId: d.id, state: "PACKED", source: "SCAN", actor: "test" });
    await expect(relinkUnitSupply(db!, { unitId: e.id, stockxOrderNumber: `03-P${run}`, actor: "admin" })).rejects.toBeInstanceOf(RelinkConflict);
    expect(await unitOf("5")).toMatchObject({ state: "ORDERED", supplierRef: null, supplySource: null });
    expect(await unitOf("4")).toMatchObject({ state: "PACKED", supplierRef: `03-P${run}` });
  });
});
