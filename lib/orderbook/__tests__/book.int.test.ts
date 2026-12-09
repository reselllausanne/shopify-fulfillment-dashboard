import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { applyObservations, findUnitsByCode, historyOf, listOpenUnits, searchUnits, setUnitState } from "../book";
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
});
