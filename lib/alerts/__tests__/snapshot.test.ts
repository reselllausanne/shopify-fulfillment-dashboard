import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { LIMITS, buildSnapshot } from "../snapshot";
import { CFG, NOW, hAgo, loops } from "./fixtures";

type Rows = unknown[];
type Args = Record<string, any>;

/**
 * A database made of read-only delegates: any write (create, update, delete, upsert) would be a TypeError here,
 * so these tests also prove the snapshot only reads.
 */
function fakeDb(o: Partial<Record<"alerts" | "units" | "lines" | "shopify" | "galaxus" | "shipments" | "feed" | "jobs" | "booked", Rows | Error>> & { bookedByChannel?: (args: Args) => Rows } = {}) {
  const calls: Array<{ table: string; args: Args }> = [];
  const read = (table: string, value: Rows | Error | undefined, fallback: Rows = []) => async (args: Args) => {
    calls.push({ table, args });
    if (value instanceof Error) throw value;
    return (value ?? fallback) as Rows;
  };
  const db = {
    stockxOrderAlert: { findMany: read("stockxOrderAlert", o.alerts) },
    orderBookUnit: {
      findMany: async (args: Args) => {
        calls.push({ table: "orderBookUnit", args });
        if (args.select?.orderKey) {
          if (o.booked instanceof Error) throw o.booked;
          return (o.bookedByChannel ? o.bookedByChannel(args) : (o.booked ?? [])) as Rows;
        }
        if (o.units instanceof Error) throw o.units;
        return (o.units ?? []) as Rows;
      },
    },
    galaxusOrderLine: { findMany: read("galaxusOrderLine", o.lines) },
    shopifyOrder: { findMany: read("shopifyOrder", o.shopify) },
    galaxusOrder: { findMany: read("galaxusOrder", o.galaxus) },
    shipment: { findMany: read("shipment", o.shipments) },
    galaxusFeedRun: { findMany: read("galaxusFeedRun", o.feed) },
    galaxusJobRun: { findMany: read("galaxusJobRun", o.jobs) },
  };
  return { db: db as unknown as PrismaClient, calls };
}

const deps = { readHalt: async () => null, heartbeats: () => ({ startedAt: hAgo(5), loops: loops() }) };
const shopOrder = (id: number, h: number, financialStatus = "PAID") => ({ shopifyOrderId: `gid://shopify/Order/${id}`, orderName: `#${id}`, createdAt: hAgo(h), financialStatus });

describe("buildSnapshot", () => {
  it("reads the open alert rows, tells the baseline marker from alerts and drops the marker", async () => {
    const { db } = fakeDb({ alerts: [{ alertType: "TO_BUY", refKey: "u1:1" }, { alertType: "_BASELINE", refKey: "v1" }] });
    const r = await buildSnapshot(db, NOW, CFG, deps);
    expect(r.baselineDone).toBe(true);
    expect(r.openRows).toEqual([{ key: "TO_BUY:u1:1" }]);
    const none = await buildSnapshot(fakeDb().db, NOW, CFG, deps);
    expect(none.baselineDone).toBe(false);
    expect(none.snapshot.partial).toBe(false);
  });

  it("asks only scope book, and bounds every query", async () => {
    const { db, calls } = fakeDb({ units: [{ id: "u1", channel: "GALAXUS_DIRECT", lineRef: "l1", state: "ORDERED" }], shopify: [shopOrder(1, 5)] });
    await buildSnapshot(db, NOW, CFG, deps);
    expect(calls.find((c) => c.table === "stockxOrderAlert")!.args.where).toEqual({ scope: "book" });
    for (const c of calls) expect(c.args.take, c.table).toBeGreaterThan(0);
    const units = calls.find((c) => c.table === "orderBookUnit" && !c.args.select.orderKey)!.args;
    expect(units.take).toBe(LIMITS.units);
    expect(units.where.channel).toEqual({ not: "DECATHLON" });
    expect(units.where.state.in).toEqual(["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED", "LABELLED", "HANDED_OVER"]);
    // A null sku must stay in: NOT (sku startsWith NER_) alone would drop it in SQL.
    expect(units.where.OR).toEqual([{ sku: null }, { NOT: { sku: { startsWith: "NER_", mode: "insensitive" } } }]);
  });

  it("looks the promised dates up for the open Galaxus lines only, by id, at most 300", async () => {
    const galaxusUnits = Array.from({ length: 320 }, (_, i) => ({ id: `u${i}`, channel: "GALAXUS_DIRECT", lineRef: `line-${i}`, state: "ORDERED" }));
    const { db, calls } = fakeDb({ units: [...galaxusUnits, { id: "s1", channel: "SHOPIFY", lineRef: "gid://x", state: "ORDERED" }, { id: "g-left", channel: "GALAXUS_DIRECT", lineRef: "line-left", state: "LABELLED" }], lines: [{ id: "line-0", arrivalDateEnd: hAgo(1) }] });
    const r = await buildSnapshot(db, NOW, CFG, deps);
    const q = calls.find((c) => c.table === "galaxusOrderLine")!.args;
    expect(q.where.id.in).toHaveLength(LIMITS.galaxusLines);
    expect(q.where.id.in).not.toContain("gid://x");
    expect(q.where.id.in).not.toContain("line-left");
    expect(r.snapshot.galaxusLines["line-0"]).toEqual({ arrivalDateEnd: hAgo(1) });
    // Lines were left out: nothing may be resolved on this pass.
    expect(r.snapshot.partial).toBe(true);
  });

  it("finds the paid Shopify orders and live Galaxus orders that the book does not know", async () => {
    const { db, calls } = fakeDb({
      shopify: [shopOrder(1, 5), shopOrder(2, 5), shopOrder(3, 5, "PENDING"), shopOrder(4, 5, "REFUNDED"), shopOrder(5, 5, "partially_refunded"), shopOrder(6, 5)],
      galaxus: [
        { id: "g-known", galaxusOrderId: "111", orderNumber: "111", orderDate: hAgo(5), expressDelivery: false, lines: [{ quantity: 1, closedAt: null }] },
        { id: "g-missing", galaxusOrderId: "222", orderNumber: "215509412", orderDate: hAgo(6), expressDelivery: true, lines: [{ quantity: 1, closedAt: null }] },
        { id: "g-closed", galaxusOrderId: "333", orderNumber: "333", orderDate: hAgo(6), expressDelivery: false, lines: [{ quantity: 1, closedAt: hAgo(1) }] },
        { id: "g-empty", galaxusOrderId: "444", orderNumber: "444", orderDate: hAgo(6), expressDelivery: false, lines: [{ quantity: 0, closedAt: null }] },
      ],
      // Shopify: the book knows order 1 by its gid and order 2 by its numeric id (older rows).
      bookedByChannel: (args) => (args.where.channel === "SHOPIFY" ? [{ orderKey: "gid://shopify/Order/1" }, { orderKey: "2" }] : [{ orderKey: "g-known" }]),
    });
    const r = await buildSnapshot(db, NOW, CFG, deps);
    expect(r.snapshot.missingOrders.map((m) => `${m.channel}:${m.subjectId}:${m.orderRef}:${m.express}`)).toEqual(["SHOPIFY:S5:#5:false", "SHOPIFY:S6:#6:false", "GALAXUS:Gg-missing:215509412:true"]);
    // Only orders old enough to be judged are read, and the window is bounded.
    const shopQuery = calls.find((c) => c.table === "shopifyOrder")!.args;
    expect(shopQuery.take).toBe(LIMITS.orders);
    expect(shopQuery.where.cancelledAt).toBeNull();
    expect(shopQuery.where.createdAt.lte).toEqual(hAgo(CFG.missingH));
    expect(shopQuery.where.createdAt.gte).toEqual(hAgo(CFG.missingMaxAgeH));
    const galaxusQuery = calls.find((c) => c.table === "galaxusOrder")!.args;
    expect(galaxusQuery.where).toMatchObject({ cancelledAt: null, archivedAt: null, deliveryType: { in: ["direct_delivery", "warehouse_delivery"] } });
    expect(r.snapshot.partial).toBe(false);
  });

  it("reads the DELR shipments that have a parcel number and the last runs", async () => {
    const { db, calls } = fakeDb({
      shipments: [
        { id: "s1", delrStatus: "ERROR", trackingNumber: "99.1", labelGeneratedAt: hAgo(3), createdAt: hAgo(4), supplierOrderRef: null, order: { orderNumber: "215509412", galaxusOrderId: "x" } },
        { id: "s2", delrStatus: "PENDING", trackingNumber: "  ", labelGeneratedAt: null, createdAt: hAgo(4), supplierOrderRef: null, order: null },
        { id: "s3abcdefgh", delrStatus: "PENDING", trackingNumber: "99.2", labelGeneratedAt: null, createdAt: hAgo(2), supplierOrderRef: "REF", order: null },
      ],
      feed: [{ scope: "stock", startedAt: hAgo(2), finishedAt: hAgo(1), success: true, errorMessage: null }],
      jobs: [{ jobName: "ops-delr-retry", finishedAt: hAgo(1), success: true }],
    });
    const r = await buildSnapshot(db, NOW, CFG, deps);
    expect(r.snapshot.shipmentsDelr).toEqual([
      { id: "s1", orderRef: "215509412", status: "ERROR", trackingNumber: "99.1", since: hAgo(3) },
      { id: "s3abcdefgh", orderRef: "REF", status: "PENDING", trackingNumber: "99.2", since: hAgo(2) },
    ]);
    expect(calls.find((c) => c.table === "shipment")!.args.take).toBe(LIMITS.shipments);
    expect(calls.find((c) => c.table === "galaxusFeedRun")!.args.take).toBe(LIMITS.feedRuns);
    expect(calls.filter((c) => c.table === "galaxusJobRun").map((c) => c.args.where.jobName)).toEqual(CFG.jobNames);
    expect(r.snapshot.feedRuns).toHaveLength(1);
    // One query per job, so the stale job cannot be pushed out by the busy one: two jobs, two queries, mocked rows twice.
    expect(r.snapshot.jobRuns).toHaveLength(2);
  });

  it("marks the snapshot partial, and leaves that part empty, when a read fails", async () => {
    const r = await buildSnapshot(fakeDb({ shipments: new Error("pool timeout") }).db, NOW, CFG, deps);
    expect(r.snapshot.partial).toBe(true);
    expect(r.snapshot.shipmentsDelr).toEqual([]);
    const u = await buildSnapshot(fakeDb({ units: new Error("relation does not exist") }).db, NOW, CFG, deps);
    expect(u.snapshot).toMatchObject({ partial: true, units: [] });
    const m = await buildSnapshot(fakeDb({ shopify: [shopOrder(1, 5)], booked: new Error("boom") }).db, NOW, CFG, deps);
    expect(m.snapshot).toMatchObject({ partial: true, missingOrders: [] });
  });

  it("marks the snapshot partial when the units were cut at the limit", async () => {
    const many = Array.from({ length: LIMITS.units }, (_, i) => ({ id: `u${i}`, channel: "SHOPIFY", lineRef: `l${i}`, state: "ORDERED" }));
    const r = await buildSnapshot(fakeDb({ units: many }).db, NOW, CFG, deps);
    expect(r.snapshot.partial).toBe(true);
  });

  it("fails the whole pass when the alert rows cannot be read (everything would look new)", async () => {
    await expect(buildSnapshot(fakeDb({ alerts: new Error("down") }).db, NOW, CFG, deps)).rejects.toThrow("down");
  });

  it("carries the halt and the heartbeats it was given", async () => {
    const halt = { since: hAgo(3), reason: "card declined" };
    const r = await buildSnapshot(fakeDb().db, NOW, CFG, { ...deps, readHalt: async () => halt });
    expect(r.snapshot.halt).toEqual(halt);
    expect(r.snapshot.heartbeats.startedAt).toEqual(hAgo(5));
  });
});
