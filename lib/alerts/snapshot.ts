import fs from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { HALT_FILE as BUYER_HALT_FILE } from "@/lib/stockxBuyer/ledger";
import { heartbeatsNow } from "./heartbeat";
import type { AlertsConfig } from "./rules";
import { BASELINE_TYPE, SCOPE, rowKey } from "./state";
import { DAY, HOUR } from "./time";
import type { AlertUnit, BuyerHalt, DelrShipment, FeedRunFacts, GalaxusLineFacts, JobRunFacts, MissingOrder, OpenRow, Snapshot } from "./types";

/**
 * One read of everything the rules need: about ten cheap indexed queries, each with a LIMIT, plus the two halt
 * files and the in-memory heartbeats. Nothing here calls Shopify, StockX or Galaxus; nothing writes; no
 * transaction (a read-only transaction through the pooler once poisoned the workers).
 *
 * A read that fails does not stop the pass: its part of the snapshot is empty and `partial` is true, which stops
 * the state module from resolving anything (the absence of an alert would prove nothing). Only the read of the
 * open alert rows is fatal: without it everything would look new.
 */

export const LIMITS = { units: 1500, galaxusLines: 300, orders: 200, shipments: 25, alertRows: 5000, feedRuns: 20, jobRuns: 5 } as const;

/** Units the book still has something to say about: to prepare, or sent without confirmation. */
const WATCHED_STATES = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED", "LABELLED", "HANDED_OVER"];
const OPEN_STATES = new Set(["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED"]);
/** Shopify `displayFinancialStatus` (GraphQL enum, upper case) of an order that was really paid. */
const PAID = new Set(["PAID", "PARTIALLY_REFUNDED"]);
const GALAXUS_DELIVERY_TYPES = ["direct_delivery", "warehouse_delivery"];
const DELR_WINDOW_DAYS = 14;

export type SnapshotResult = { snapshot: Snapshot; openRows: OpenRow[]; baselineDone: boolean };

export type SnapshotDeps = {
  readHalt?: () => Promise<BuyerHalt>;
  heartbeats?: () => Snapshot["heartbeats"];
};

const numericTail = (gid: string) => /(\d+)$/.exec(gid)?.[1] ?? null;

/** "2026-12-10T01:20:00.000Z reason" → the date, falling back to the file's own date. */
async function readHaltFile(file: string): Promise<BuyerHalt> {
  let text: string;
  try {
    text = (await fs.readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
  const [first = "", ...rest] = text.split(/\s+/);
  const parsed = Date.parse(first);
  const since = Number.isFinite(parsed) ? new Date(parsed) : await fs.stat(file).then((s) => s.mtime, () => new Date());
  return { since, reason: (Number.isFinite(parsed) ? rest.join(" ") : text).slice(0, 120) || "halt" };
}

/** The two halt files of the buyer (unified supervisor, Galaxus night worker): the oldest one counts. */
export async function readBuyerHalt(): Promise<BuyerHalt> {
  const nightDir = process.env.NIGHT_BUYER_DATA_DIR || path.join(process.cwd(), ".data");
  const halts = (await Promise.all([readHaltFile(BUYER_HALT_FILE), readHaltFile(path.join(nightDir, "night-buyer.halt"))])).filter((h): h is NonNullable<BuyerHalt> => h !== null);
  return halts.sort((a, b) => a.since.getTime() - b.since.getTime())[0] ?? null;
}

export async function buildSnapshot(db: PrismaClient, now: Date, cfg: AlertsConfig, deps: SnapshotDeps = {}): Promise<SnapshotResult> {
  let partial = false;
  const soft = async <T>(label: string, fallback: T, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      partial = true;
      console.warn(`[alerts] read failed (${label}): ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    }
  };
  const t = now.getTime();

  // The open alert rows come first and are the one fatal read.
  const rows = await db.stockxOrderAlert.findMany({ where: { scope: SCOPE }, select: { alertType: true, refKey: true }, take: LIMITS.alertRows });
  if (rows.length >= LIMITS.alertRows) partial = true;
  const baselineDone = rows.some((r) => r.alertType === BASELINE_TYPE);
  const openRows: OpenRow[] = rows.filter((r) => r.alertType !== BASELINE_TYPE).map((r) => ({ key: rowKey(r) }));

  const units = await soft<AlertUnit[]>("units", [], async () => {
    const found = await db.orderBookUnit.findMany({
      where: {
        state: { in: WATCHED_STATES },
        channel: { not: "DECATHLON" },
        // NER_ lines ship by themselves; a null sku must stay in (NOT on a null is null in SQL).
        OR: [{ sku: null }, { NOT: { sku: { startsWith: "NER_", mode: "insensitive" } } }],
      },
      orderBy: [{ express: "desc" }, { orderedAt: "asc" }],
      take: LIMITS.units,
      select: { id: true, channel: true, orderRef: true, lineRef: true, unitIndex: true, productName: true, sizeLabel: true, sku: true, express: true, orderedAt: true, state: true, stateAt: true, supplierName: true, supplierRef: true, tracking: true, eta: true, purchasedAt: true, supplyCancelledAt: true },
    });
    if (found.length >= LIMITS.units) partial = true;
    return found;
  });

  const lineIds: string[] = [];
  for (const u of units) if (u.channel.startsWith("GALAXUS") && OPEN_STATES.has(u.state) && !lineIds.includes(u.lineRef)) lineIds.push(u.lineRef);
  if (lineIds.length > LIMITS.galaxusLines) partial = true;
  const galaxusLines = await soft<Record<string, GalaxusLineFacts>>("galaxus lines", {}, async () => {
    const out: Record<string, GalaxusLineFacts> = {};
    if (!lineIds.length) return out;
    const lines = await db.galaxusOrderLine.findMany({ where: { id: { in: lineIds.slice(0, LIMITS.galaxusLines) } }, select: { id: true, arrivalDateEnd: true }, take: LIMITS.galaxusLines });
    for (const l of lines) out[l.id] = { arrivalDateEnd: l.arrivalDateEnd };
    return out;
  });

  const missingOrders = await soft<MissingOrder[]>("orders missing from the book", [], () => findMissingOrders(db, now, cfg));

  const shipmentsDelr = await soft<DelrShipment[]>("DELR shipments", [], async () => {
    const found = await db.shipment.findMany({
      where: { delrStatus: { in: ["PENDING", "ERROR"] }, trackingNumber: { not: null }, createdAt: { gte: new Date(t - DELR_WINDOW_DAYS * DAY) } },
      orderBy: { createdAt: "desc" },
      take: LIMITS.shipments,
      select: { id: true, delrStatus: true, trackingNumber: true, labelGeneratedAt: true, createdAt: true, supplierOrderRef: true, order: { select: { orderNumber: true, galaxusOrderId: true } } },
    });
    return found
      .filter((s) => String(s.trackingNumber ?? "").trim() !== "" && (s.delrStatus === "PENDING" || s.delrStatus === "ERROR"))
      .map((s): DelrShipment => ({
        id: s.id,
        orderRef: String(s.order?.orderNumber ?? s.order?.galaxusOrderId ?? s.supplierOrderRef ?? s.id.slice(0, 8)),
        status: s.delrStatus as "PENDING" | "ERROR",
        trackingNumber: String(s.trackingNumber),
        since: s.labelGeneratedAt ?? s.createdAt,
      }));
  });

  const feedRuns = await soft<FeedRunFacts[]>("feed runs", [], async () => {
    const found = await db.galaxusFeedRun.findMany({ orderBy: { startedAt: "desc" }, take: LIMITS.feedRuns, select: { scope: true, startedAt: true, finishedAt: true, success: true, errorMessage: true } });
    return found.map((r) => ({ scope: r.scope, startedAt: r.startedAt, finishedAt: r.finishedAt, success: r.success, errorMessage: r.errorMessage }));
  });

  const jobRuns = await soft<JobRunFacts[]>("job runs", [], async () => {
    const perJob = await Promise.all(cfg.jobNames.map((jobName) => db.galaxusJobRun.findMany({ where: { jobName }, orderBy: { startedAt: "desc" }, take: LIMITS.jobRuns, select: { jobName: true, finishedAt: true, success: true } })));
    return perJob.flat();
  });

  const halt = await soft<BuyerHalt>("halt files", null, deps.readHalt ?? readBuyerHalt);

  const snapshot: Snapshot = {
    units: units.map((u) => ({ ...u })),
    galaxusLines,
    shipmentsDelr,
    missingOrders,
    heartbeats: deps.heartbeats ? deps.heartbeats() : heartbeatsNow(t),
    halt,
    feedRuns,
    jobRuns,
    partial,
  };
  return { snapshot, openRows, baselineDone };
}

/**
 * Paid, live Shopify orders and live Galaxus orders (direct or warehouse delivery) of the last days that have no
 * unit in the book. Only orders old enough to be judged are read (the rules apply the delay): the 200 most recent
 * of them per channel, then one lookup of their keys in the book.
 */
async function findMissingOrders(db: PrismaClient, now: Date, cfg: AlertsConfig): Promise<MissingOrder[]> {
  const t = now.getTime();
  const window = { gte: new Date(t - cfg.missingMaxAgeH * HOUR), lte: new Date(t - cfg.missingH * HOUR) };
  const [shop, galaxus] = await Promise.all([
    db.shopifyOrder.findMany({ where: { createdAt: window, cancelledAt: null }, orderBy: { createdAt: "desc" }, take: LIMITS.orders, select: { shopifyOrderId: true, orderName: true, createdAt: true, financialStatus: true } }),
    db.galaxusOrder.findMany({
      where: { orderDate: window, cancelledAt: null, archivedAt: null, deliveryType: { in: GALAXUS_DELIVERY_TYPES } },
      orderBy: { orderDate: "desc" },
      take: LIMITS.orders,
      select: { id: true, galaxusOrderId: true, orderNumber: true, orderDate: true, expressDelivery: true, lines: { select: { quantity: true, closedAt: true }, take: 50 } },
    }),
  ]);
  const paid = shop.filter((o) => PAID.has(String(o.financialStatus ?? "").trim().toUpperCase()));
  const live = galaxus.filter((o) => o.lines.some((l) => Number(l.quantity ?? 0) > 0 && !l.closedAt));

  const shopKeys = paid.flatMap((o) => [o.shopifyOrderId, numericTail(o.shopifyOrderId)].filter((k): k is string => Boolean(k)));
  const [shopKnown, galaxusKnown] = await Promise.all([
    shopKeys.length ? db.orderBookUnit.findMany({ where: { channel: "SHOPIFY", orderKey: { in: shopKeys } }, select: { orderKey: true }, distinct: ["orderKey"], take: LIMITS.orders * 2 }) : Promise.resolve([]),
    live.length ? db.orderBookUnit.findMany({ where: { channel: { in: ["GALAXUS_DIRECT", "GALAXUS_WAREHOUSE"] }, orderKey: { in: live.map((o) => o.id) } }, select: { orderKey: true }, distinct: ["orderKey"], take: LIMITS.orders }) : Promise.resolve([]),
  ]);
  const shopSeen = new Set(shopKnown.map((r) => r.orderKey));
  const galaxusSeen = new Set(galaxusKnown.map((r) => r.orderKey));

  const out: MissingOrder[] = [];
  for (const o of paid) {
    const n = numericTail(o.shopifyOrderId);
    if (shopSeen.has(o.shopifyOrderId) || (n && shopSeen.has(n))) continue;
    out.push({ channel: "SHOPIFY", subjectId: `S${n ?? o.shopifyOrderId}`, orderRef: o.orderName, createdAt: o.createdAt, express: false });
  }
  for (const o of live) {
    if (galaxusSeen.has(o.id)) continue;
    out.push({ channel: "GALAXUS", subjectId: `G${o.id}`, orderRef: String(o.orderNumber ?? o.galaxusOrderId), createdAt: o.orderDate, express: Boolean(o.expressDelivery) });
  }
  return out;
}
