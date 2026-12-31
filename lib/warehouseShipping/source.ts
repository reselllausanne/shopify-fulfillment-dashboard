import { prisma } from "@/app/lib/prisma";
import { withCatalogImages } from "@/lib/orderbook/images";
import { withCatalogStyles } from "@/lib/orderbook/styles";
import { bookTablesExist, findUnitsByCode, lastSeenAt, listOpenUnits, oldestChannelReadAt, searchUnits, type BookUnit } from "@/lib/orderbook/book";
import { targetState, trackingKeys } from "@/lib/orderbook/rules";
import { getLastSyncReport, observeAll, syncOrderBook } from "@/lib/orderbook/sync";
import { CHANNEL_LABEL, CHANNEL_LABEL_SCREEN, OPEN_STATES, STATE_LABEL, type Channel, type UnitObservation, type UnitState } from "@/lib/orderbook/types";
import type { CodeHit, SearchHit, ShippingLineInput, ShippingSnapshot, ShippingSource, UnitSupply } from "@/lib/warehouse/shipping";

/**
 * The channel side of the shipping screen, read from the order book: the screen never asks a channel itself.
 * The book is refreshed from the channels when its last reading is older than FRESH_MS (the background worker
 * normally keeps it younger than that). Without the book's tables (migration not run) the channels are read
 * directly, so the screen still works.
 */

export const FRESH_MS = 90_000;
const FALLBACK_CACHE_MS = 60_000;
const REPORT_MAX_AGE_MS = 10 * 60_000;

export type UnitLike = Pick<
  BookUnit,
  | "channel"
  | "orderRef"
  | "orderKey"
  | "channelOrderId"
  | "lineRef"
  | "unitIndex"
  | "productName"
  | "sizeLabel"
  | "gtin"
  | "sku"
  | "imageUrl"
  | "customerName"
  | "countryCode"
  | "express"
  | "orderedAt"
  | "state"
  | "supplierName"
  | "supplierRef"
  | "tracking"
  | "eta"
  | "purchasedAt"
  | "supplyCancelledAt"
>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Where the pair of one unit stands, in the shipping screen's words. */
export function supplyOf(u: UnitLike): UnitSupply {
  const base = { tracking: u.tracking, supplierRef: u.supplierRef, eta: iso(u.eta), index: u.unitIndex, purchasedAt: iso(u.purchasedAt), state: u.state };
  const outside = u.supplierName && u.supplierName !== "STOCKX" ? { supplierName: u.supplierName } : {};
  switch (u.state as UnitState) {
    case "IN_STOCK":
    case "PICKED":
    case "PACKED":
      return { ...base, stage: "IN_STOCK", tracking: null, supplierRef: null, eta: null };
    case "ARRIVED":
      return { ...base, stage: "ARRIVED", eta: null };
    case "BOUGHT":
    case "IN_TRANSIT":
      // Another supplier serves the line but no purchase of ours is recorded: nothing to wait for from StockX.
      if (u.supplierName && u.supplierName !== "STOCKX" && !u.supplierRef && !u.tracking) return { ...base, stage: "OTHER_SUPPLIER", supplierName: u.supplierName };
      return { ...base, stage: "BOUGHT", ...outside };
    default:
      return { ...base, stage: u.supplyCancelledAt ? "SUPPLIER_CANCELLED" : "NOT_BOUGHT" };
  }
}

/** Open units → the lines of the shipping screen, one entry per unit still to ship. */
export function linesFromUnits(units: UnitLike[], quantities: Map<string, number> = new Map()): ShippingLineInput[] {
  const lines = new Map<string, ShippingLineInput>();
  for (const u of units) {
    if (!OPEN_STATES.includes(u.state as UnitState)) continue;
    const key = `${u.channel}:${u.lineRef}`;
    const line =
      lines.get(key) ??
      ({
        channel: u.channel,
        channelLabel: CHANNEL_LABEL[u.channel as Channel] ?? u.channel,
        orderRef: u.orderRef,
        orderKey: u.orderKey,
        channelOrderId: u.channelOrderId,
        lineRef: u.lineRef,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        gtin: u.gtin,
        sku: u.sku,
        imageUrl: u.imageUrl,
        customerName: u.customerName,
        countryCode: u.countryCode,
        express: u.express,
        orderDate: u.orderedAt.toISOString(),
        labelScreen: CHANNEL_LABEL_SCREEN[u.channel as Channel] ?? "/warehouse/emballage",
        lineQuantity: quantities.get(key) ?? 0,
        units: [],
      } satisfies ShippingLineInput);
    line.units.push(supplyOf(u));
    lines.set(key, line);
  }
  for (const l of lines.values()) {
    l.units.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    l.lineQuantity = Math.max(l.lineQuantity ?? 0, ...l.units.map((u) => (u.index ?? 0) + 1));
  }
  return [...lines.values()];
}

/** A channel reading not written anywhere, shaped like a book unit. */
export function unitFromObservation(o: UnitObservation, now: Date = new Date()): UnitLike {
  const t = targetState(o);
  return {
    channel: o.channel,
    orderRef: o.orderRef,
    orderKey: o.orderKey,
    channelOrderId: o.channelOrderId,
    lineRef: o.lineRef,
    unitIndex: o.unitIndex,
    productName: o.productName,
    sizeLabel: o.sizeLabel,
    gtin: o.gtin,
    sku: o.sku,
    imageUrl: o.imageUrl,
    customerName: o.customerName,
    countryCode: o.countryCode,
    express: o.express,
    orderedAt: o.orderedAt,
    state: t.state,
    supplierName: o.supply.supplierName,
    supplierRef: o.supply.supplierRef,
    tracking: o.supply.tracking,
    eta: o.supply.eta,
    purchasedAt: o.supply.purchasedAt,
    supplyCancelledAt: t.supplyCancelled ? now : null,
  };
}

// ───────────────────────────── Reading ─────────────────────────────

let tables: { ok: boolean; at: number } | null = null;

/** Whether the book is installed here; a missing book is asked about again every 10 minutes. */
async function hasBook(): Promise<boolean> {
  if (tables && (tables.ok || Date.now() - tables.at < REPORT_MAX_AGE_MS)) return tables.ok;
  const ok = await bookTablesExist(prisma).catch(() => false);
  tables = { ok, at: Date.now() };
  return ok;
}

/** One read of the book in flight at a time, per kind (stations asking together share it, and its channel pass). */
const reading: { plain: Promise<ShippingSnapshot> | null; fresh: Promise<ShippingSnapshot> | null } = { plain: null, fresh: null };

function fromBook(fresh: boolean): Promise<ShippingSnapshot> {
  const slot = fresh ? "fresh" : "plain";
  const running = reading[slot];
  if (running) return running;
  const p = readBook(fresh).finally(() => {
    if (reading[slot] === p) reading[slot] = null;
  });
  reading[slot] = p;
  return p;
}

async function readBook(fresh: boolean): Promise<ShippingSnapshot> {
  const seen = await oldestChannelReadAt(prisma);
  if (fresh || !seen || Date.now() - seen.getTime() > FRESH_MS) await syncOrderBook({ force: fresh });
  const units = await listOpenUnits(prisma);
  const lineRefs = [...new Set(units.map((u) => u.lineRef))];
  const quantities = new Map<string, number>();
  for (let i = 0; i < lineRefs.length; i += 1000) {
    const groups = await prisma.orderBookUnit.groupBy({ by: ["channel", "lineRef"], where: { lineRef: { in: lineRefs.slice(i, i + 1000) } }, _count: { _all: true } });
    for (const g of groups) quantities.set(`${g.channel}:${g.lineRef}`, g._count._all);
  }
  const report = getLastSyncReport();
  const warnings = report && Date.now() - Date.parse(report.at) < REPORT_MAX_AGE_MS ? report.warnings : [];
  const at = (await lastSeenAt(prisma)) ?? new Date();
  return { lines: linesFromUnits(units, quantities), warnings, at: at.toISOString() };
}

let fallback: { at: number; snapshot: Promise<ShippingSnapshot> } | null = null;

async function withoutBook(fresh: boolean): Promise<ShippingSnapshot> {
  if (fresh || !fallback || Date.now() - fallback.at > FALLBACK_CACHE_MS) {
    const snapshot = observeAll().then(({ observations, warnings }) => ({
      lines: linesFromUnits(observations.map((o) => unitFromObservation(o))),
      warnings: ["Carnet de commandes non installé sur cette base : lecture directe des canaux.", ...warnings],
      at: new Date().toISOString(),
    }));
    fallback = { at: Date.now(), snapshot };
    snapshot.catch(() => fallback?.snapshot === snapshot && (fallback = null));
  }
  return fallback.snapshot;
}

/** Units found by a search → one hit per order line, open lines first, then the most recent. */
export function hitsFromUnits(units: UnitLike[]): SearchHit[] {
  const hits = new Map<string, SearchHit>();
  for (const u of units) {
    const key = `${u.channel}:${u.lineRef}`;
    const open = OPEN_STATES.includes(u.state as UnitState);
    const hit =
      hits.get(key) ??
      ({
        channel: u.channel,
        channelLabel: CHANNEL_LABEL[u.channel as Channel] ?? u.channel,
        orderRef: u.orderRef,
        channelOrderId: u.channelOrderId,
        lineRef: u.lineRef,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        gtin: u.gtin,
        sku: u.sku,
        customerName: u.customerName,
        orderDate: u.orderedAt.toISOString(),
        units: [],
        open: 0,
      } satisfies SearchHit);
    hit.units.push({ unitIndex: u.unitIndex, state: u.state, stateLabel: STATE_LABEL[u.state as UnitState] ?? u.state, open });
    if (open) hit.open += 1;
    hits.set(key, hit);
  }
  for (const h of hits.values()) h.units.sort((a, b) => a.unitIndex - b.unitIndex);
  return [...hits.values()].sort((a, b) => Number(b.open > 0) - Number(a.open > 0) || b.orderDate.localeCompare(a.orderDate));
}

/** Marketplace lines rarely carry a photo or a style code: the catalogue gives them (by barcode, provider key, style code). */
const withPhotos = async (s: ShippingSnapshot): Promise<ShippingSnapshot> => ({ ...s, lines: await withCatalogStyles(prisma, await withCatalogImages(prisma, s.lines)) });

export const shippingSource: ShippingSource = {
  list: async (opts) => withPhotos(await ((await hasBook()) ? fromBook(Boolean(opts?.fresh)) : withoutBook(Boolean(opts?.fresh)))),
  trackingKeys,
  async search(query) {
    if (!(await hasBook())) return [];
    return hitsFromUnits(await searchUnits(prisma, query)).slice(0, 30);
  },
  async findByCode(code) {
    if (!(await hasBook())) return [];
    return (await findUnitsByCode(prisma, code)).map(
      (h): CodeHit => ({
        kind: h.kind as CodeHit["kind"],
        channel: h.unit.channel,
        lineRef: h.unit.lineRef,
        unitIndex: h.unit.unitIndex,
        orderRef: h.unit.orderRef,
        state: h.unit.state,
        stateLabel: STATE_LABEL[h.unit.state as UnitState] ?? h.unit.state,
        open: OPEN_STATES.includes(h.unit.state as UnitState),
      })
    );
  },
};
