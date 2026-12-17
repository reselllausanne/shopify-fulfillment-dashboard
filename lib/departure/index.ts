import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { shopifyOrderIdAliases } from "@/app/lib/swissPostCustomerTracking";
import { zurichParts } from "@/lib/alerts/time";
import { listWatchedParcels, parcelFromDecathlonShipment, parcelFromGalaxusShipment, parcelFromShopifyRecord, type WatchedParcel } from "@/lib/lostParcel/parcels";
import { compactTracking, swissPostTrackingLink, zurichDay } from "@/lib/lostParcel/stuck";
import { findUnitsByCode, setUnitState } from "@/lib/orderbook/book";
import { STATE_LABEL, STATE_RANK, type UnitState } from "@/lib/orderbook/types";
import { swissPostMailpieceIds } from "@/lib/swissPostTracking";
import type { WarehouseConn } from "@/lib/warehouse/db";
import { invalid, notFound } from "@/lib/warehouse/errors";
import type { ActorContext } from "@/lib/warehouse/types";

/**
 * The departure scan: each parcel is scanned when it goes into the carrier's bag. That scan is the only proof a
 * parcel left the building. It is written on the parcel's tracking row (OutboundParcelTracking.handedOverAt,
 * who, which desk) and in the order book (HANDED_OVER for a unit not yet confirmed to its channel, a dated
 * note otherwise: the channel was told at label time and must not be told again).
 *
 * From the hand-over, the outbound watch (lib/outboundTracking) waits for the carrier's first scan: three
 * business days without one is a problem (SAV task + push). Everything in Europe/Zurich.
 */

/** Daily deadline, Zurich wall clock: parcels go to the post office before this time. */
export const DEPARTURE_DEADLINE = "16:00";
/** Parcels labelled before this day were shipped from the old screen without a departure scan: not counted as "never scanned out". */
export const DEPARTURE_SCAN_SINCE = new Date("2026-12-17T00:00:00Z");
/** A labelled parcel is "to hand over" for this long; after that it lives in the admin's Post alerts. */
const TO_HAND_OVER_WINDOW_MS = 3 * 86_400_000;

export type DepartureParcel = {
  key: string;
  trackingNumber: string;
  trackingUrl: string;
  channel: string;
  orderName: string;
  orderRef: string;
  portalRef: string | null;
  shippedAt: string;
  handedOverAt: string | null;
  handedOverBy: string | null;
  carrierStatus: string | null;
};

export type DepartureUnit = { unitId: string; productName: string | null; sizeLabel: string | null; state: UnitState; stateLabel: string };

export type DepartureScanResult = {
  parcel: DepartureParcel;
  units: DepartureUnit[];
  /** The parcel had already been scanned out (by whom, when): nothing changed. */
  already: boolean;
  warnings: string[];
};

export type DepartureBoard = {
  at: string;
  deadline: string;
  /** Minutes left before the deadline today; negative after it. */
  minutesLeft: number;
  handedOverToday: DepartureParcel[];
  toHandOver: DepartureParcel[];
};

/** "991234561234567890" → "99.12.345612.34567890", the way some tables store it. */
function dotted(id: string): string | null {
  return /^\d{18}$/.test(id) ? `${id.slice(0, 2)}.${id.slice(2, 4)}.${id.slice(4, 10)}.${id.slice(10)}` : null;
}

/** Every spelling a table may hold for a scanned parcel number. */
export function numberVariants(raw: string): string[] {
  const trimmed = raw.trim();
  const compact = compactTracking(trimmed);
  const out = new Set<string>([trimmed, compact, compact.toUpperCase()]);
  for (const id of swissPostMailpieceIds([trimmed, compact])) {
    out.add(id);
    const d = dotted(id);
    if (d) out.add(d);
  }
  return [...out].filter(Boolean);
}

/** The row key the outbound watch uses: the first Swiss Post mailpiece id, else the compact number. */
export function parcelKeyOf(raw: string): string {
  return swissPostMailpieceIds([raw, compactTracking(raw)])[0] ?? compactTracking(raw);
}

function toParcel(r: {
  key: string;
  trackingNumber: string;
  channel: string;
  orderName: string;
  orderRef: string;
  portalRef: string | null;
  shippedAt: Date;
  handedOverAt: Date | null;
  handedOverBy: string | null;
  status: string | null;
}): DepartureParcel {
  return {
    key: r.key,
    trackingNumber: r.trackingNumber,
    trackingUrl: swissPostTrackingLink(r.key),
    channel: r.channel,
    orderName: r.orderName,
    orderRef: r.orderRef,
    portalRef: r.portalRef,
    shippedAt: r.shippedAt.toISOString(),
    handedOverAt: r.handedOverAt ? r.handedOverAt.toISOString() : null,
    handedOverBy: r.handedOverBy,
    carrierStatus: r.status,
  };
}

/** The parcel a scanned number names, from the label sources (Shopify records, Galaxus and Decathlon shipments). */
async function parcelFromLabelSources(variants: string[]): Promise<WatchedParcel | null> {
  const shopify = await prisma.shopifyFulfillmentRecord.findMany({
    where: { OR: [{ trackingNumber: { in: variants } }, { swissPostLabelId: { in: variants } }, { swissPostBarcode: { in: variants } }] },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { id: true, shopifyOrderId: true, shopifyOrderName: true, trackingNumber: true, trackingUrl: true, trackingCompany: true, swissPostLabelId: true, swissPostBarcode: true, swissPostStatus: true, labelGeneratedAt: true, createdAt: true },
  });
  for (const r of shopify) {
    const ids = shopifyOrderIdAliases(r.shopifyOrderId);
    const order = ids.length ? await prisma.shopifyOrder.findFirst({ where: { shopifyOrderId: { in: ids } }, select: { shopifyOrderId: true, orderName: true, cancelledAt: true, financialStatus: true } }) : null;
    const p = parcelFromShopifyRecord(r, order, { keepUntilFinal: true });
    if (p) return p;
  }
  const galaxus = await prisma.shipment.findMany({
    where: { trackingNumber: { in: variants } },
    orderBy: { shippedAt: "desc" },
    take: 3,
    select: { trackingNumber: true, carrierFinal: true, carrierRaw: true, shippedAt: true, order: { select: { galaxusOrderId: true, orderNumber: true, cancelledAt: true, deliveryType: true } } },
  });
  for (const s of galaxus) {
    const p = parcelFromGalaxusShipment(s);
    if (p) return p;
  }
  const decathlon = await prisma.decathlonShipment.findMany({
    where: { trackingNumber: { in: variants } },
    orderBy: { shippedAt: "desc" },
    take: 3,
    select: { trackingNumber: true, carrierFinal: true, carrierRaw: true, shippedAt: true, order: { select: { orderId: true, orderNumber: true, orderState: true } } },
  });
  for (const s of decathlon) {
    const p = parcelFromDecathlonShipment(s);
    if (p) return p;
  }
  return null;
}

async function operatorName(conn: WarehouseConn, ctx: ActorContext): Promise<string | null> {
  if (!ctx.operatorId) return null;
  const rows = await conn.$queryRaw<{ name: string }[]>(Prisma.sql`SELECT "name" FROM "WarehouseOperator" WHERE "id" = ${ctx.operatorId}`);
  return rows[0]?.name ?? null;
}

async function stationName(conn: WarehouseConn, ctx: ActorContext): Promise<string | null> {
  if (!ctx.stationId) return null;
  const rows = await conn.$queryRaw<{ name: string; code: string }[]>(Prisma.sql`SELECT "name", "code" FROM "WarehouseStation" WHERE "id" = ${ctx.stationId}`);
  return rows[0]?.name ?? rows[0]?.code ?? null;
}

const SCANNED_OUT_NOTE = "Remis à la Poste (scan de départ)";

/**
 * One parcel scanned at the door. Finds its tracking row (or creates it from the label sources, the outbound
 * watch would have created it within two hours anyway), stamps the hand-over, and moves the order book.
 */
export async function scanDeparture(conn: WarehouseConn, input: { code: string }, ctx: ActorContext, now: Date = new Date()): Promise<DepartureScanResult> {
  const raw = String(input.code ?? "").trim();
  if (!raw) throw invalid("Scanne l'étiquette du colis.");
  const variants = numberVariants(raw);
  const warnings: string[] = [];

  let row = await prisma.outboundParcelTracking.findFirst({ where: { OR: [{ key: { in: variants } }, { trackingNumber: { in: variants } }] } });
  if (!row) {
    const parcel = await parcelFromLabelSources(variants);
    if (parcel) {
      row = await prisma.outboundParcelTracking.upsert({
        where: { key: parcel.mailpieceIds[0] ?? parcel.key },
        create: { key: parcel.mailpieceIds[0] ?? parcel.key, trackingNumber: parcel.trackingNumber, channel: parcel.channel, orderName: parcel.orderName, orderRef: parcel.orderRef, portalRef: parcel.portalRef ?? null, shippedAt: parcel.shippedAt },
        update: {},
      });
    }
  }

  // Units of the order book this parcel carries (OUT_TRACKING only: an inbound StockX AWB shares short keys).
  const hits = (await findUnitsByCode(prisma, raw)).filter((h) => h.kind === "OUT_TRACKING");
  if (!row && hits.length === 0) {
    throw notFound("Colis inconnu : aucune étiquette faite ici avec ce numéro. Vérifie que tu scannes l'étiquette Poste du colis, pas celle du fournisseur.");
  }
  if (!row) {
    // The book knows the parcel but no label source does (a label made in shadow mode): a row from the book.
    const u = hits[0].unit;
    const key = parcelKeyOf(raw);
    row = await prisma.outboundParcelTracking.upsert({
      where: { key },
      create: { key, trackingNumber: u.outTracking ?? raw, channel: u.channel, orderName: u.orderRef, orderRef: u.orderRef, shippedAt: u.stateAt ?? now },
      update: {},
    });
  }

  const already = Boolean(row.handedOverAt);
  if (!already) {
    const [by, station] = await Promise.all([operatorName(conn, ctx), stationName(conn, ctx)]);
    row = await prisma.outboundParcelTracking.update({ where: { id: row.id }, data: { handedOverAt: now, handedOverBy: by ?? ctx.role, handedOverStation: station } });
  }

  const units: DepartureUnit[] = [];
  for (const { unit } of hits) {
    const state = unit.state as UnitState;
    if (state === "CANCELLED") warnings.push(`${unit.productName ?? "Une paire"} : commande annulée. Ce colis ne devrait pas partir.`);
    if (state === "RETURNED") warnings.push(`${unit.productName ?? "Une paire"} : marquée retournée.`);
    if (!already) {
      const actor = row.handedOverBy ?? null;
      if (STATE_RANK[state] < STATE_RANK.HANDED_OVER) {
        await setUnitState(prisma, { unitId: unit.id, state: "HANDED_OVER", source: "SCAN", actor, note: SCANNED_OUT_NOTE }, now);
        units.push({ unitId: unit.id, productName: unit.productName, sizeLabel: unit.sizeLabel, state: "HANDED_OVER", stateLabel: STATE_LABEL.HANDED_OVER });
        continue;
      }
      // Already confirmed to the channel (told at label time): the departure is a dated fact, not a step back.
      await prisma.orderBookEvent.create({ data: { unitId: unit.id, kind: "FACT", source: "SCAN", actor, note: SCANNED_OUT_NOTE, payload: { field: "handedOver", to: now.toISOString() }, at: now } });
    }
    units.push({ unitId: unit.id, productName: unit.productName, sizeLabel: unit.sizeLabel, state, stateLabel: STATE_LABEL[state] ?? state });
  }
  if (hits.length === 0) warnings.push("Le carnet de commandes ne connaît pas ce colis : seul le suivi Poste est tenu.");

  return { parcel: toParcel(row), units, already, warnings };
}

/** Midnight of the Zurich day `now` falls in, as an instant. */
export function zurichStartOfDay(now: Date): Date {
  const ymd = zurichDay(now);
  for (const offsetH of [1, 2, 0, 3]) {
    const d = new Date(Date.parse(`${ymd}T00:00:00Z`) - offsetH * 3_600_000);
    const p = zurichParts(d);
    if (p.ymd === ymd && p.hour === 0 && p.minute === 0) return d;
  }
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - 3_600_000);
}

/** Minutes between the Zurich wall clock of `now` and HH:MM today (negative once past). */
export function minutesUntilDeadline(now: Date, deadline = DEPARTURE_DEADLINE): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(deadline);
  const target = m ? Number(m[1]) * 60 + Number(m[2]) : 16 * 60;
  const p = zurichParts(now);
  return target - (p.hour * 60 + p.minute);
}

let syncedAt = 0;
/** The watch creates tracking rows every two hours; the door must see a label made a minute ago. */
async function syncRecentRows(now: Date): Promise<void> {
  if (now.getTime() - syncedAt < 60_000) return;
  syncedAt = now.getTime();
  const { parcels } = await listWatchedParcels(prisma, { now, windowDays: 2, keepUntilFinal: true });
  const withId = parcels.filter((p) => p.mailpieceIds[0]);
  if (!withId.length) return;
  const known = new Set((await prisma.outboundParcelTracking.findMany({ where: { key: { in: withId.map((p) => p.mailpieceIds[0]) } }, select: { key: true } })).map((r) => r.key));
  const fresh = withId.filter((p) => !known.has(p.mailpieceIds[0]));
  if (!fresh.length) return;
  await prisma.outboundParcelTracking.createMany({
    data: fresh.map((p) => ({ key: p.mailpieceIds[0], trackingNumber: p.trackingNumber, channel: p.channel, orderName: p.orderName, orderRef: p.orderRef, portalRef: p.portalRef ?? null, shippedAt: p.shippedAt })),
    skipDuplicates: true,
  });
}

/** What the door shows: handed over today, and the labelled parcels still in the building. */
export async function departureBoard(now: Date = new Date()): Promise<DepartureBoard> {
  await syncRecentRows(now).catch(() => undefined);
  const dayStart = zurichStartOfDay(now);
  const [handed, waiting] = await Promise.all([
    prisma.outboundParcelTracking.findMany({ where: { handedOverAt: { gte: dayStart } }, orderBy: { handedOverAt: "desc" }, take: 500 }),
    prisma.outboundParcelTracking.findMany({
      where: {
        handedOverAt: null,
        stoppedAt: null,
        shippedAt: { gte: new Date(Math.max(now.getTime() - TO_HAND_OVER_WINDOW_MS, DEPARTURE_SCAN_SINCE.getTime())) },
        OR: [{ status: null }, { status: "NOT_YET_SENT" }],
      },
      orderBy: { shippedAt: "asc" },
      take: 500,
    }),
  ]);
  return {
    at: now.toISOString(),
    deadline: DEPARTURE_DEADLINE,
    minutesLeft: minutesUntilDeadline(now),
    handedOverToday: handed.map(toParcel),
    toHandOver: waiting.map(toParcel),
  };
}

/** The wall screen's figures: parcels handed over today, parcels labelled but still here. */
export async function departureSummary(now: Date = new Date()): Promise<{ deadline: string; minutesLeft: number; handedOver: number; toHandOver: number }> {
  const board = await departureBoard(now);
  return { deadline: board.deadline, minutesLeft: board.minutesLeft, handedOver: board.handedOverToday.length, toHandOver: board.toHandOver.length };
}
