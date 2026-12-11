import { describe, expect, it, vi } from "vitest";
import type { LostParcelFacts, LostParcelTaskRef } from "@/lib/sav/tasks";
import { readSwissPostParcel, type CarrierFetch } from "./carrier";
import { listWatchedParcels, saveShopifyFinalStatus, type ParcelDb, type WatchedParcel } from "./parcels";
import { carriedState, runLostParcelScan, type ScanConfig, type ScanSummary } from "./scan";

/**
 * Swiss Post's fair use, pass after pass, with only the HTTP answers and the database faked: the real listing of
 * our parcels, the real reading of the Swiss Post answers, the real memory handed from one pass to the next.
 * Answers shaped like the "Track consignments" OpenAPI 0.85.0; the numbers are made up, nothing reaches the network.
 */

const cfg: ScanConfig = { threshold: 3, windowDays: 21, maxReads: 600, concurrency: 1, breakAfter: 12, push: false };
const thursday = new Date("2026-12-10T07:30:00Z"); // 08:30 in Zurich

const SHOP_DELIVERED = "991200000000000001";
const SHOP_MOVING = "991200000000000002";
const GX_DELIVERED = "991200000000000003";
const GX_SILENT = "991200000000000004";

type Answer = { ok: boolean; status: number; data: unknown; retryAfter?: string | null };
const ok = (data: unknown): Answer => ({ ok: true, status: 200, data });
const mailpieces = (id: string, status: string) =>
  ok({
    mailpieces: [{ mailpieceKey: `key-${id}`, mailpieceId: id, status: { status, title: status }, lastUpdateTimestamp: "2026-12-09T10:00:00.000+01:00", attributes: { userIsSender: true } }],
    _metadata: { limit: 20, offset: 0, totalCount: 1, hasMore: false },
  });
const events = (...timestamps: string[]) => ok({ events: timestamps.map((timestamp) => ({ timestamp, code: "4000", title: "Tri", location: { city: "Daillens" } })) });

/** The Swiss Post tracking API as the watch sees it, counting the requests per parcel number. */
function fakeSwissPost() {
  const asked: string[] = [];
  const answers: Record<string, () => Answer> = {
    [SHOP_DELIVERED]: () => mailpieces(SHOP_DELIVERED, "DELIVERED"),
    [SHOP_MOVING]: () => mailpieces(SHOP_MOVING, "ON_GOING_DELIVERY"),
    [GX_DELIVERED]: () => mailpieces(GX_DELIVERED, "DELIVERED"),
    [GX_SILENT]: () => mailpieces(GX_SILENT, "ON_GOING_DELIVERY"),
  };
  const eventsOf: Record<string, () => Answer> = {
    [`key-${SHOP_MOVING}`]: () => events("2026-12-09T16:00:00.000+01:00"),
    [`key-${GX_SILENT}`]: () => events("2026-11-28T09:00:00.000+01:00"),
  };
  const api: CarrierFetch = {
    search: vi.fn(async (id: string) => {
      asked.push(id);
      return answers[id]?.() ?? { ok: false, status: 404, data: { detail: "The mailpiece could not be found." } };
    }),
    events: vi.fn(async (key: string) => {
      asked.push(key.replace(/^key-/, ""));
      return eventsOf[key]?.() ?? { ok: false, status: 500, data: "boom" };
    }),
  };
  return { api, answers, asked };
}

/** Our database: two Shopify labels made at the scan station, two Galaxus shipments. */
function fakeDb() {
  const records = [SHOP_DELIVERED, SHOP_MOVING].map((n, i) => ({
    id: `rec-${i + 1}`,
    shopifyOrderId: `gid://shopify/Order/${7001 + i}`,
    shopifyOrderName: `#${8101 + i}`,
    trackingNumber: n,
    trackingUrl: null,
    trackingCompany: "Swiss Post",
    swissPostLabelId: n,
    swissPostBarcode: null,
    swissPostStatus: "OK" as string | null,
    labelGeneratedAt: new Date("2026-11-27T15:00:00Z"),
    createdAt: new Date("2026-11-27T15:00:00Z"),
  }));
  const shipments = [GX_DELIVERED, GX_SILENT].map((n, i) => ({
    trackingNumber: `${n.slice(0, 2)}.${n.slice(2, 4)}.${n.slice(4, 10)}.${n.slice(10)}`,
    carrierFinal: "SWISS_POST",
    carrierRaw: null,
    shippedAt: new Date("2026-11-26T15:00:00Z"),
    order: { galaxusOrderId: `21130728${i}`, orderNumber: null, cancelledAt: null, deliveryType: "direct_delivery" },
  }));
  const db = {
    shopifyFulfillmentRecord: {
      findMany: vi.fn(async () => records.map((r) => ({ ...r }))),
      updateMany: vi.fn(async ({ where, data }: { where: { id: { in: string[] } }; data: { swissPostStatus: string } }) => {
        const hits = records.filter((r) => where.id.in.includes(r.id));
        hits.forEach((r) => (r.swissPostStatus = data.swissPostStatus));
        return { count: hits.length };
      }),
    },
    shopifyOrder: { findMany: vi.fn(async () => []) },
    shipment: { findMany: vi.fn(async () => shipments) },
    decathlonShipment: { findMany: vi.fn(async () => []) },
  };
  return { db, records };
}

/** The SAV tasks of the lost parcels, in memory. */
function fakeTasks() {
  const byKey = new Map<string, LostParcelTaskRef>();
  const byId = (id: string) => [...byKey.values()].find((t) => t.id === id);
  return {
    byKey,
    tasksByKey: async () => new Map(byKey),
    openTask: vi.fn(async (p: WatchedParcel, facts: LostParcelFacts) => {
      const t = byKey.get(p.key);
      if (t) {
        if (t.status === "OPEN") t.parcel = facts;
        return { created: false };
      }
      byKey.set(p.key, { id: `task-${p.key}`, status: "OPEN", orderName: p.orderName, channel: p.channel, orderRef: p.orderRef, parcel: facts });
      return { created: true };
    }),
    refreshTask: vi.fn(async (id: string, facts: LostParcelFacts) => {
      const t = byId(id);
      if (!t || t.status !== "OPEN") return false;
      t.parcel = facts;
      return true;
    }),
    closeTask: vi.fn(async (id: string, _decision: string, facts: LostParcelFacts) => {
      const t = byId(id);
      if (!t || t.status !== "OPEN") return false;
      t.status = "DONE";
      t.parcel = facts;
      return true;
    }),
  };
}

function world() {
  const swissPost = fakeSwissPost();
  const { db, records } = fakeDb();
  const tasks = fakeTasks();
  let last: ScanSummary | null = null;
  /** One recorded pass: what it asked Swiss Post, and its summary (handed to the next pass like the run log does). */
  const pass = async (now: Date, clock: Date = now) => {
    swissPost.asked.length = 0;
    const summary = await runLostParcelScan({
      now,
      cfg,
      dryRun: false,
      previous: carriedState(last),
      clock: () => clock,
      listParcels: () => listWatchedParcels(db as unknown as ParcelDb, { now, windowDays: cfg.windowDays }),
      tasksByKey: tasks.tasksByKey,
      read: (p) => readSwissPostParcel(p.mailpieceIds, swissPost.api),
      openTask: tasks.openTask,
      refreshTask: tasks.refreshTask,
      closeTask: tasks.closeTask,
      saveFinalStatus: (p, status) => saveShopifyFinalStatus(db as never, p.recordIds ?? [], status),
      push: async () => false,
    });
    // The run log keeps the summary as JSON.
    last = JSON.parse(JSON.stringify(summary)) as ScanSummary;
    return { summary, asked: [...swissPost.asked].sort() };
  };
  return { pass, swissPost, records, tasks };
}

describe("Swiss Post's fair use, pass after pass", () => {
  it("never asks again about a delivered parcel, nor about one silent for 10 days, and waits after a 429", async () => {
    const w = world();

    // Pass 1: every parcel is asked once; the delivered ones without their events.
    const first = await w.pass(thursday);
    expect(first.asked).toEqual([SHOP_DELIVERED, SHOP_MOVING, SHOP_MOVING, GX_DELIVERED, GX_SILENT, GX_SILENT].sort());
    expect(first.summary).toMatchObject({ checked: 4, savedFinal: 2, stuck: 1, opened: 1, trackingStopped: 1 });
    // Rule 1: the Shopify parcel keeps "DELIVERED" on its record (our table only), the Galaxus one stays in the memory.
    expect(w.records.find((r) => r.trackingNumber === SHOP_DELIVERED)?.swissPostStatus).toBe("DELIVERED");
    expect(w.records.find((r) => r.trackingNumber === SHOP_MOVING)?.swissPostStatus).toBe("OK");
    expect(first.summary.memory.final).toEqual({ "2026-12-10": [GX_DELIVERED] });
    // Rule 2: the Galaxus parcel silent since 28.11 gets its task, open, saying the tracking stopped.
    expect(w.tasks.byKey.get(GX_SILENT)).toMatchObject({ status: "OPEN", parcel: { trackingStoppedAt: thursday.toISOString() } });

    // Pass 2, the afternoon: only the parcel still moving is asked.
    const second = await w.pass(new Date("2026-12-10T14:30:00Z"));
    expect(second.asked).toEqual([SHOP_MOVING, SHOP_MOVING]);
    expect(second.summary).toMatchObject({ checked: 1, skippedFinal: 1, skippedSilent: 1 });
    expect(w.tasks.byKey.get(GX_SILENT)?.status).toBe("OPEN");

    // Pass 3: Swiss Post answers 429 with a Retry-After of an hour; the pass stops there.
    w.swissPost.answers[SHOP_MOVING] = () => ({ ok: false, status: 429, data: { status: 429, detail: "Too Many Requests" }, retryAfter: "3600" });
    const friday = new Date("2026-12-11T07:30:00Z");
    const third = await w.pass(friday, new Date("2026-12-11T07:31:00Z"));
    expect(third.asked).toEqual([SHOP_MOVING]);
    expect(third.summary.rateLimited).toEqual({ at: "2026-12-11T07:31:00.000Z", retryAfter: "3600", until: "2026-12-11T08:31:00.000Z" });

    // A pass (the script by hand) half an hour later asks nothing.
    w.swissPost.answers[SHOP_MOVING] = () => mailpieces(SHOP_MOVING, "DELIVERED");
    const early = await w.pass(new Date("2026-12-11T08:00:00Z"));
    expect(early.asked).toEqual([]);
    expect(early.summary).toMatchObject({ pausedUntil: "2026-12-11T08:31:00.000Z", notAsked: 1 });

    // After the time Swiss Post gave, the parcel is asked again: delivered, and then never asked again.
    const later = await w.pass(new Date("2026-12-11T14:30:00Z"));
    expect(later.asked).toEqual([SHOP_MOVING]);
    expect(w.records.every((r) => r.swissPostStatus === "DELIVERED")).toBe(true);
    const monday = await w.pass(new Date("2026-12-14T07:30:00Z"));
    expect(monday.asked).toEqual([]);
    // The memory still holds the Galaxus parcel delivered on Thursday.
    expect(monday.summary.memory.final).toEqual({ "2026-12-10": [GX_DELIVERED] });
  });
});
