import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { applyObservations, findUnitsByCode, historyOf, listOpenUnits, searchUnits, setUnitState, setUnitSupply } from "../book";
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
