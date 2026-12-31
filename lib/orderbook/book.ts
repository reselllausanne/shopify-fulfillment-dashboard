import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { invalidateShippingBoard } from "@/lib/warehouse/boardCache";
import { codesFor, decideState, isOutsideSupply, lookupCodes, plainRef, relinkDecision, relinkMark, RELINK_PREFIX, RELINK_UNREAD, targetState, trackingKeys } from "./rules";
import { LEFT_STATES, OPEN_STATES, STATE_RANK, type Channel, type StateSource, type UnitObservation, type UnitState } from "./types";

/**
 * Reading and writing the book. Every write is idempotent: the same observation applied twice changes nothing
 * the second time, so a sync that fails half-way is repaired by the next one.
 */

/** The book writes several tables at once and needs the client's own transactions. */
export type BookDb = PrismaClient;

export type BookUnit = Prisma.OrderBookUnitGetPayload<Record<string, never>>;

const TERMINAL: readonly UnitState[] = ["CONFIRMED", "DELIVERED", "CANCELLED", "RETURNED"];

/** States a channel still has something to say about: not yet confirmed to it, not dead. */
export const UNSETTLED_STATES: readonly UnitState[] = [...OPEN_STATES, "LABELLED", "HANDED_OVER"];

export type ApplyResult = { observed: number; created: number; updated: number; closed: number; reopened: number };

const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date ? Number(a ?? NaN) === Number(b ?? NaN) : (a ?? null) === (b ?? null));

const CHUNK = 200;
/** Interactive transactions: the application's client is extended, and extended clients refuse the array form. */
const TX = { maxWait: 10_000, timeout: 60_000 };

type EventRow = Prisma.OrderBookEventCreateManyInput;
type CodeRow = Prisma.OrderBookCodeCreateManyInput;

/**
 * What the channels see, written into the book. Units never seen are created; units seen again are moved
 * only where the rules allow (see decideState); facts that changed leave a FACT event.
 */
export async function applyObservations(db: BookDb, observations: UnitObservation[], now: Date = new Date()): Promise<ApplyResult> {
  const result: ApplyResult = { observed: observations.length, created: 0, updated: 0, closed: 0, reopened: 0 };
  if (!observations.length) return result;

  const byChannel = new Map<Channel, UnitObservation[]>();
  for (const o of observations) byChannel.set(o.channel, [...(byChannel.get(o.channel) ?? []), o]);

  for (const [channel, list] of byChannel) {
    const lineRefs = [...new Set(list.map((o) => o.lineRef))];
    const existing = new Map<string, BookUnit>();
    for (let i = 0; i < lineRefs.length; i += 500) {
      const rows = await db.orderBookUnit.findMany({ where: { channel, lineRef: { in: lineRefs.slice(i, i + 500) } } });
      for (const r of rows) existing.set(`${r.lineRef}:${r.unitIndex}`, r);
    }

    const creates: Prisma.OrderBookUnitCreateManyInput[] = [];
    const updates: Array<{ id: string; data: Prisma.OrderBookUnitUpdateInput }> = [];
    const events: EventRow[] = [];
    const codes: CodeRow[] = [];
    const seen: string[] = [];

    for (const o of list) {
      const key = `${o.lineRef}:${o.unitIndex}`;
      const target = targetState(o);
      const prior = existing.get(key);
      if (!prior) {
        const id = randomUUID();
        const closed = TERMINAL.includes(target.state);
        creates.push({
          id,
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
          state: target.state,
          stateAt: now,
          stateSource: "CHANNEL",
          supplierName: o.supply.supplierName,
          supplierRef: o.supply.supplierRef,
          purchasedAt: o.supply.purchasedAt,
          tracking: o.supply.tracking,
          eta: o.supply.eta,
          supplyCancelledAt: target.supplyCancelled ? now : null,
          outTracking: o.outTracking,
          note: o.channelNote,
          firstSeenAt: now,
          lastSeenAt: now,
          closedAt: closed ? now : null,
        });
        events.push({ unitId: id, kind: "STATE", fromState: null, toState: target.state, source: "CHANNEL", note: o.channelNote, at: now });
        for (const c of codesFor({ orderRef: o.orderRef, channelOrderId: o.channelOrderId, supplierRef: o.supply.supplierRef, tracking: o.supply.tracking, outTracking: o.outTracking, gtin: o.gtin })) {
          codes.push({ code: c.code, kind: c.kind, unitId: id });
        }
        result.created += 1;
        continue;
      }

      seen.push(prior.id);
      // Facts are the channel's own, so they overwrite; a word about the unit (product, customer) too.
      const data: Prisma.OrderBookUnitUpdateInput = {};
      const facts: Array<[keyof BookUnit, unknown]> = [
        ["orderRef", o.orderRef],
        ["orderKey", o.orderKey],
        ["channelOrderId", o.channelOrderId],
        ["productName", o.productName],
        ["sizeLabel", o.sizeLabel],
        ["gtin", o.gtin],
        ["sku", o.sku],
        ["imageUrl", o.imageUrl],
        ["customerName", o.customerName],
        ["countryCode", o.countryCode],
        ["express", o.express],
        ["orderedAt", o.orderedAt],
      ];
      for (const [field, value] of facts) if (!same(prior[field], value)) (data as Record<string, unknown>)[field] = value;

      const supplyKnown = o.supply.stage !== "NONE";
      // A link a person corrected stands as long as the channel repeats what was overruled; once the channel
      // names the same purchase, or a new one, its facts lead again.
      const relink = relinkDecision(prior.supplySource, prior.supplierRef, o.supply.supplierRef);
      const relinkKept = relink.keep;
      if (relink.source !== undefined) data.supplySource = relink.source;
      // A purchase a person, the mailbox or the GOAT buyer gave stands as long as the channel knows of none.
      // So does one made after the channel's own fell through: the channel goes on repeating the cancelled number.
      const replaced = o.supply.stage === "CANCELLED" && isOutsideSupply(prior.supplySource) && !prior.supplyCancelledAt && Boolean(prior.supplierRef) && plainRef(prior.supplierRef) !== plainRef(o.supply.supplierRef);
      const keptSupply = relinkKept || replaced || (!supplyKnown && isOutsideSupply(prior.supplySource));
      // A purchase that fell through keeps its references (that is the history); one that simply vanished is forgotten.
      const supply: Array<[keyof BookUnit, unknown]> = keptSupply
        ? []
        : supplyKnown || prior.supplyCancelledAt === null
        ? [
            ["supplierName", o.supply.supplierName],
            ["supplierRef", o.supply.supplierRef],
            ["tracking", o.supply.tracking],
            ["eta", o.supply.eta],
            ["purchasedAt", o.supply.purchasedAt],
          ]
        : [];
      for (const [field, value] of supply) {
        if (same(prior[field], value)) continue;
        // The same purchase, and the channel simply has no parcel number or date for it: what StockX, the mailbox
        // or a person found stays.
        if (value === null && (field === "tracking" || field === "eta" || field === "purchasedAt") && prior.supplierRef && plainRef(prior.supplierRef) === plainRef(o.supply.supplierRef)) continue;
        if (o.supply.stage === "CANCELLED" && value === null) continue;
        (data as Record<string, unknown>)[field] = value;
        // The channel now knows the purchase: its facts take over from what a person had entered.
        if (supplyKnown && prior.supplySource) data.supplySource = null;
        if (field === "tracking" || field === "supplierRef" || field === "supplierName") {
          events.push({ unitId: prior.id, kind: "FACT", source: "CHANNEL", note: factNote(field, value), payload: { field, from: prior[field] ?? null, to: value ?? null } as Prisma.InputJsonValue, at: now });
        }
      }
      if (relinkKept || replaced) {
        // The channel speaks of a purchase that is not this unit's any more.
      } else if (target.supplyCancelled && !prior.supplyCancelledAt) {
        data.supplyCancelledAt = now;
        events.push({ unitId: prior.id, kind: "FACT", source: "CHANNEL", note: "Achat annulé par le fournisseur.", at: now });
      } else if (!target.supplyCancelled && prior.supplyCancelledAt && (o.supply.stage === "BOUGHT" || o.supply.stage === "IN_TRANSIT" || o.supply.stage === "ARRIVED" || o.supply.stage === "OTHER_SUPPLIER")) {
        data.supplyCancelledAt = null;
      }
      if (o.outTracking && !same(prior.outTracking, o.outTracking)) {
        data.outTracking = o.outTracking;
        events.push({ unitId: prior.id, kind: "FACT", source: "CHANNEL", note: `Colis client ${o.outTracking}.`, payload: { field: "outTracking", from: prior.outTracking, to: o.outTracking }, at: now });
      }

      // The channel proposes "ordered, nothing bought" for a unit a person has bought elsewhere: that is no news.
      // Under a corrected link, where the channel's purchase stands says nothing about this unit: only its own
      // words (label, shipment, cancellation) move it.
      const proposed =
        relinkKept && o.channelState === "OPEN" && OPEN_STATES.includes(prior.state as UnitState)
          ? (prior.state as UnitState)
          : keptSupply && target.state === "ORDERED" && (prior.state === "BOUGHT" || prior.state === "IN_TRANSIT")
            ? (prior.state as UnitState)
            : target.state;
      const decision = decideState({ state: prior.state as UnitState, stateSource: prior.stateSource as StateSource }, proposed);
      const note = decision.note ?? (decision.changed ? o.channelNote : null);
      if (decision.changed) {
        data.state = decision.state;
        data.stateAt = now;
        data.stateSource = "CHANNEL";
        data.closedAt = TERMINAL.includes(decision.state) ? now : null;
        events.push({ unitId: prior.id, kind: "STATE", fromState: prior.state, toState: decision.state, source: "CHANNEL", note, at: now });
        if (TERMINAL.includes(decision.state)) result.closed += 1;
        else if (TERMINAL.includes(prior.state as UnitState) || LEFT_STATES.includes(prior.state as UnitState)) result.reopened += 1;
      }
      // A warning the channel keeps repeating is written once.
      if (note && prior.note !== note) {
        data.note = note;
        if (!decision.changed) events.push({ unitId: prior.id, kind: "NOTE", source: "CHANNEL", note, at: now });
      }

      if (Object.keys(data).length) {
        updates.push({ id: prior.id, data });
        result.updated += 1;
        if ("orderRef" in data || "channelOrderId" in data || "supplierRef" in data || "tracking" in data || "outTracking" in data || "gtin" in data) {
          const merged = { ...prior, ...(data as Partial<BookUnit>) };
          for (const c of codesFor(merged)) codes.push({ code: c.code, kind: c.kind, unitId: prior.id });
        }
      }
    }

    // New units, their first event and their codes land together or not at all.
    for (let i = 0; i < creates.length; i += CHUNK) {
      const slice = creates.slice(i, i + CHUNK);
      const ids = new Set(slice.map((c) => c.id as string));
      await db.$transaction(
        async (tx) => {
          await tx.orderBookUnit.createMany({ data: slice });
          await tx.orderBookEvent.createMany({ data: events.filter((e) => ids.has(e.unitId)) });
          await tx.orderBookCode.createMany({ data: codes.filter((c) => ids.has(c.unitId)), skipDuplicates: true });
        },
        TX
      );
    }
    for (let i = 0; i < updates.length; i += CHUNK) {
      const slice = updates.slice(i, i + CHUNK);
      const ids = new Set(slice.map((u) => u.id));
      await db.$transaction(
        async (tx) => {
          for (const u of slice) await tx.orderBookUnit.update({ where: { id: u.id }, data: u.data });
          await tx.orderBookEvent.createMany({ data: events.filter((e) => ids.has(e.unitId)) });
          await tx.orderBookCode.createMany({ data: codes.filter((c) => ids.has(c.unitId)), skipDuplicates: true });
        },
        TX
      );
    }
    for (let i = 0; i < seen.length; i += 1000) {
      await db.orderBookUnit.updateMany({ where: { id: { in: seen.slice(i, i + 1000) } }, data: { lastSeenAt: now } });
    }
  }
  return result;
}

function factNote(field: string, value: unknown): string {
  if (field === "tracking") return value ? `Suivi fournisseur ${String(value)}.` : "Suivi fournisseur retiré.";
  if (field === "supplierRef") return value ? `Achat ${String(value)}.` : "Achat retiré.";
  return value ? `Fournisseur ${String(value)}.` : "Fournisseur retiré.";
}

// ───────────────────────────── Scans and people ─────────────────────────────

/**
 * A scan or a person moves one unit. Never goes against a later state the same source already set; a channel
 * cannot undo it afterwards (see decideState).
 */
export async function setUnitState(
  db: BookDb,
  input: { unitId: string; state: UnitState; source: Exclude<StateSource, "CHANNEL">; actor: string | null; note?: string | null; outTracking?: string | null },
  now: Date = new Date()
): Promise<BookUnit> {
  const prior = await db.orderBookUnit.findUniqueOrThrow({ where: { id: input.unitId } });
  const data: Prisma.OrderBookUnitUpdateInput = {};
  if (prior.state !== input.state) {
    data.state = input.state;
    data.stateAt = now;
    data.stateSource = input.source;
    data.closedAt = TERMINAL.includes(input.state) ? now : null;
  }
  if (input.outTracking && prior.outTracking !== input.outTracking) data.outTracking = input.outTracking;
  return db.$transaction(async (tx) => {
    const unit = await tx.orderBookUnit.update({ where: { id: prior.id }, data });
    await tx.orderBookEvent.create({
      data: { unitId: prior.id, kind: prior.state === input.state ? "NOTE" : "STATE", fromState: prior.state, toState: input.state, source: input.source, actor: input.actor, note: input.note ?? null, at: now },
    });
    await tx.orderBookCode.createMany({ data: codesFor({ ...prior, outTracking: input.outTracking ?? prior.outTracking }).map((c) => ({ ...c, unitId: prior.id })), skipDuplicates: true });
    return unit;
  }, TX).finally(invalidateShippingBoard);
}

export type SupplyInput = {
  unitId: string;
  /** OPERATOR: a person typed it; MAIL: found in the order mailbox; STOCKX: read on the StockX account itself. */
  source: "OPERATOR" | "MAIL" | "STOCKX" | "GOAT";
  actor: string | null;
  supplierName?: string | null;
  supplierRef?: string | null;
  tracking?: string | null;
  eta?: Date | null;
  purchasedAt?: Date | null;
  /** The supplier said "shipped" without giving a parcel number yet: the unit moves to IN_TRANSIT all the same. */
  shippedAt?: Date | null;
  /** The supplier said "delivered" (its mail, its account): the pair has arrived, the unit moves to ARRIVED. */
  deliveredAt?: Date | null;
  note?: string | null;
};

/**
 * A person, or the order mailbox, says where the pair comes from: a purchase made outside the channels' knowledge.
 * Fields left undefined keep their value. An ordered or bought unit moves to BOUGHT, or IN_TRANSIT when a parcel
 * number is known; a unit further along, or cancelled, keeps its state. The channel will not erase this purchase
 * while it knows of none (see applyObservations).
 */
export async function setUnitSupply(db: BookDb, input: SupplyInput, now: Date = new Date()): Promise<BookUnit> {
  const prior = await db.orderBookUnit.findUniqueOrThrow({ where: { id: input.unitId } });
  const source: StateSource = input.source === "OPERATOR" ? "OPERATOR" : "SYSTEM";
  // What the supplier's account or mailbox adds to a link a person corrected does not undo the correction.
  const keepsRelink = relinkMark(prior.supplySource) !== null && input.source !== "OPERATOR";
  // Nor does it make the channel forget a purchase only we know of: the status read on the account is not its origin.
  const keepsOrigin = keepsRelink || (isOutsideSupply(prior.supplySource) && Boolean(prior.supplierRef) && (input.source === "STOCKX" || input.source === "GOAT"));
  const data: Prisma.OrderBookUnitUpdateInput = { supplySource: keepsOrigin ? prior.supplySource : input.source };
  const events: EventRow[] = [];
  for (const field of ["supplierName", "supplierRef", "tracking", "eta", "purchasedAt"] as const) {
    const value = input[field];
    if (value === undefined || same(prior[field], value)) continue;
    (data as Record<string, unknown>)[field] = value;
    if (field !== "eta" && field !== "purchasedAt") {
      events.push({ unitId: prior.id, kind: "FACT", source, actor: input.actor, note: factNote(field, value), payload: { field, from: prior[field] ?? null, to: value ?? null } as Prisma.InputJsonValue, at: now });
    }
  }
  if (prior.supplyCancelledAt) data.supplyCancelledAt = null;
  const tracking = input.tracking === undefined ? prior.tracking : input.tracking;
  // A delivery seen (the supplier's "delivered" mail): the pair is here, whatever the parcel number says.
  const wanted: UnitState = input.deliveredAt ? "ARRIVED" : tracking || input.shippedAt ? "IN_TRANSIT" : "BOUGHT";
  const state = prior.state as UnitState;
  const moves = (state === "ORDERED" || state === "BOUGHT" || state === "IN_TRANSIT") && STATE_RANK[wanted] > STATE_RANK[state];
  const where = input.source === "STOCKX" ? "sur le compte StockX" : "dans la boîte mail de commande";
  const defaultNote = input.source === "OPERATOR" ? "Achat saisi à la main." : input.deliveredAt ? `Livraison vue ${where}.` : input.shippedAt && !tracking ? `Expédition vue ${where}.` : `Suivi trouvé ${where}.`;
  if (moves) {
    data.state = wanted;
    data.stateAt = now;
    data.stateSource = source;
    events.push({ unitId: prior.id, kind: "STATE", fromState: prior.state, toState: wanted, source, actor: input.actor, note: input.note ?? defaultNote, at: now });
  } else if (input.note || events.length) {
    events.push({ unitId: prior.id, kind: "NOTE", source, actor: input.actor, note: input.note ?? defaultNote, at: now });
  }
  return db.$transaction(async (tx) => {
    const unit = await tx.orderBookUnit.update({ where: { id: prior.id }, data });
    if (events.length) await tx.orderBookEvent.createMany({ data: events });
    await tx.orderBookCode.createMany({ data: codesFor(unit).map((c) => ({ ...c, unitId: prior.id })), skipDuplicates: true });
    return unit;
  }, TX).finally(invalidateShippingBoard);
}

/**
 * The supplier cancelled or refunded the purchase (its own word, read on its account): the pair is to be bought
 * again. A bought or in-transit unit goes back to ORDERED; the purchase references stay (that is the history).
 * A unit already here, or further along, is left alone: the cancellation is then a money matter, not a stock one.
 */
export async function cancelUnitSupply(db: BookDb, input: { unitId: string; actor: string | null; note?: string | null }, now: Date = new Date()): Promise<BookUnit> {
  const prior = await db.orderBookUnit.findUniqueOrThrow({ where: { id: input.unitId } });
  const state = prior.state as UnitState;
  const data: Prisma.OrderBookUnitUpdateInput = {};
  const events: EventRow[] = [];
  const note = input.note ?? "Achat annulé par le fournisseur (lu sur son compte).";
  if (!prior.supplyCancelledAt) {
    data.supplyCancelledAt = now;
    events.push({ unitId: prior.id, kind: "FACT", source: "SYSTEM", actor: input.actor, note, at: now });
  }
  if (state === "BOUGHT" || state === "IN_TRANSIT") {
    data.state = "ORDERED";
    data.stateAt = now;
    data.stateSource = "SYSTEM";
    data.closedAt = null;
    events.push({ unitId: prior.id, kind: "STATE", fromState: prior.state, toState: "ORDERED", source: "SYSTEM", actor: input.actor, note, at: now });
  }
  if (!Object.keys(data).length) return prior;
  return db.$transaction(async (tx) => {
    const unit = await tx.orderBookUnit.update({ where: { id: prior.id }, data });
    if (events.length) await tx.orderBookEvent.createMany({ data: events });
    return unit;
  }, TX).finally(invalidateShippingBoard);
}

export class RelinkConflict extends Error {}

/** A purchase can be moved from a unit that still waits for it, not from one already in a parcel. */
const RELEASABLE: readonly UnitState[] = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED"];
const RELINKABLE: readonly UnitState[] = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK"];

/**
 * A person corrects the automatic matching: "this StockX order is the pair bought for this unit". Written in the
 * book only (the channel's own copy of the link is not touched).
 *
 * The purchase serves one unit: when another unit still waiting carries this number, the purchase moves here with
 * what is known of it (parcel number, promised date, how far it is) and the other unit goes back to "ordered".
 * Refused when that other unit is already picked, packed or gone: the pair is in its parcel. The unit keeps the
 * corrected link while the channel repeats the old one (see applyObservations).
 */
export async function relinkUnitSupply(db: BookDb, input: { unitId: string; stockxOrderNumber: string; actor: string | null }, now: Date = new Date()): Promise<{ unit: BookUnit; changed: boolean; released: BookUnit[] }> {
  const ref = plainRef(input.stockxOrderNumber);
  if (!ref) throw new RelinkConflict("Numéro d'achat manquant.");
  const prior = await db.orderBookUnit.findUniqueOrThrow({ where: { id: input.unitId } });
  if (plainRef(prior.supplierRef) === ref && !prior.supplyCancelledAt) return { unit: prior, changed: false, released: [] };
  const holders = await db.orderBookUnit.findMany({ where: { supplierRef: { equals: ref, mode: "insensitive" }, id: { not: prior.id }, state: { notIn: ["CANCELLED", "RETURNED", "CONFIRMED", "DELIVERED"] } } });
  const stuck = holders.find((h) => !RELEASABLE.includes(h.state as UnitState));
  if (stuck) throw new RelinkConflict(`Cet achat est déjà dans le colis de la commande ${stuck.orderRef}.`);

  // What the channel says is noted at its next reading; a unit corrected before keeps what was noted then.
  const mark = (u: BookUnit) => `${RELINK_PREFIX}${relinkMark(u.supplySource) ?? RELINK_UNREAD}`;
  const from = holders[0] ?? null;
  const state = prior.state as UnitState;
  const wanted: UnitState = from && from.state !== "ORDERED" ? (from.state as UnitState) : "BOUGHT";
  const moves = RELINKABLE.includes(state) && state !== wanted;
  const tracking = from?.tracking ?? null;

  return db.$transaction(async (tx) => {
    const released: BookUnit[] = [];
    for (const h of holders) {
      const back = h.state !== "ORDERED";
      const note = `Achat ${ref} relié à la commande ${prior.orderRef} par une personne.`;
      released.push(
        await tx.orderBookUnit.update({
          where: { id: h.id },
          data: { supplierName: null, supplierRef: null, tracking: null, eta: null, purchasedAt: null, supplyCancelledAt: null, supplySource: mark(h), ...(back ? { state: "ORDERED", stateAt: now, stateSource: "OPERATOR" } : {}) },
        })
      );
      await tx.orderBookEvent.create({ data: { unitId: h.id, kind: back ? "STATE" : "NOTE", fromState: h.state, toState: "ORDERED", source: "OPERATOR", actor: input.actor, note, payload: { field: "supplierRef", from: h.supplierRef, to: null } as Prisma.InputJsonValue, at: now } });
      await tx.orderBookCode.deleteMany({ where: { unitId: h.id, OR: [{ kind: "SUPPLIER", code: plainRef(h.supplierRef) }, { kind: "TRACKING", code: { in: trackingKeys(h.tracking) } }] } });
    }
    const unit = await tx.orderBookUnit.update({
      where: { id: prior.id },
      data: {
        supplierName: "STOCKX",
        supplierRef: ref,
        tracking,
        eta: from?.eta ?? null,
        purchasedAt: from?.purchasedAt ?? null,
        supplyCancelledAt: null,
        supplySource: mark(prior),
        ...(moves ? { state: wanted, stateAt: now, stateSource: "OPERATOR" } : {}),
      },
    });
    await tx.orderBookEvent.createMany({
      data: [
        { unitId: prior.id, kind: "FACT", source: "OPERATOR", actor: input.actor, note: factNote("supplierRef", ref), payload: { field: "supplierRef", from: prior.supplierRef ?? null, to: ref } as Prisma.InputJsonValue, at: now },
        { unitId: prior.id, kind: moves ? "STATE" : "NOTE", fromState: prior.state, toState: moves ? wanted : prior.state, source: "OPERATOR", actor: input.actor, note: `Achat relié à la main${from ? ` (il était sur la commande ${from.orderRef})` : ""}.`, at: now },
      ],
    });
    // The former purchase and its parcel no longer name this unit; the new ones do.
    const stale: Prisma.OrderBookCodeWhereInput[] = [];
    if (prior.supplierRef) stale.push({ kind: "SUPPLIER", code: plainRef(prior.supplierRef) });
    if (prior.tracking && prior.tracking !== tracking) stale.push({ kind: "TRACKING", code: { in: trackingKeys(prior.tracking) } });
    if (stale.length) await tx.orderBookCode.deleteMany({ where: { unitId: prior.id, OR: stale } });
    await tx.orderBookCode.createMany({ data: codesFor(unit).map((c) => ({ ...c, unitId: prior.id })), skipDuplicates: true });
    return { unit, changed: true, released };
  }, TX).finally(invalidateShippingBoard);
}

/**
 * Units that have no event or no code (a write that failed half-way, an older installation) get their first
 * event and their codes back. A few hundred per pass; nothing else is touched.
 */
export async function repairBook(db: BookDb, now: Date = new Date()): Promise<{ events: number; codes: number }> {
  const out = { events: 0, codes: 0 };
  const bare = await db.orderBookUnit.findMany({ where: { events: { none: {} } }, take: 500 });
  if (bare.length) {
    await db.orderBookEvent.createMany({
      data: bare.map((u): EventRow => ({ unitId: u.id, kind: "STATE", fromState: null, toState: u.state, source: "SYSTEM", note: "Reprise : historique commencé ici.", at: now })),
    });
    out.events = bare.length;
  }
  const uncoded = await db.orderBookUnit.findMany({ where: { codes: { none: {} } }, take: 500 });
  if (uncoded.length) {
    const rows: CodeRow[] = uncoded.flatMap((u) => codesFor(u).map((c) => ({ code: c.code, kind: c.kind, unitId: u.id })));
    if (rows.length) await db.orderBookCode.createMany({ data: rows, skipDuplicates: true });
    out.codes = uncoded.length;
  }
  return out;
}

// ───────────────────────────── Reading ─────────────────────────────

/** Everything still to prepare, express first then oldest first: the order of the shipping screen. */
export async function listOpenUnits(db: BookDb, opts: { channels?: Channel[]; states?: readonly UnitState[] } = {}): Promise<BookUnit[]> {
  return db.orderBookUnit.findMany({
    where: { state: { in: [...(opts.states ?? OPEN_STATES)] }, ...(opts.channels?.length ? { channel: { in: opts.channels } } : {}) },
    orderBy: [{ express: "desc" }, { orderedAt: "asc" }, { lineRef: "asc" }, { unitIndex: "asc" }],
  });
}

/** Units a channel still has to settle, for the feeders to ask the channel about. */
export async function listUnsettledUnits(db: BookDb, channel: Channel): Promise<BookUnit[]> {
  return db.orderBookUnit.findMany({ where: { channel, state: { in: [...UNSETTLED_STATES] } } });
}

/** Units the desk saw leaving, by order line, oldest first (see leavingOrder). */
export type SeenLeaving = ReadonlyMap<string, number[]>;

/**
 * For the lines of several units: the ones a scan or a person last put in a parcel that left. Read BEFORE the channel is
 * asked: a parcel closed in between is then in the channel's count and not yet here, never the other way round.
 */
export async function listSeenLeaving(db: BookDb, channels: Channel[], lineRefs?: string[]): Promise<SeenLeaving> {
  if (lineRefs && !lineRefs.length) return new Map();
  const rows = await db.$queryRaw<Array<{ lineRef: string; unitIndex: number }>>(Prisma.sql`
    SELECT u."lineRef", u."unitIndex"
    FROM "OrderBookUnit" u
    JOIN LATERAL (
      SELECT e."toState", e."at" FROM "OrderBookEvent" e
      WHERE e."unitId" = u."id" AND e."kind" = 'STATE' AND e."source" <> 'CHANNEL'
      ORDER BY e."at" DESC LIMIT 1
    ) last ON true
    WHERE u."channel" IN (${Prisma.join(channels)})
      ${lineRefs ? Prisma.sql`AND u."lineRef" IN (${Prisma.join(lineRefs)})` : Prisma.empty}
      AND last."toState" IN (${Prisma.join([...LEFT_STATES])})
      AND EXISTS (SELECT 1 FROM "OrderBookUnit" v WHERE v."channel" = u."channel" AND v."lineRef" = u."lineRef" AND v."unitIndex" <> u."unitIndex")
    ORDER BY last."at", u."unitIndex"`);
  const out = new Map<string, number[]>();
  for (const r of rows) out.set(r.lineRef, [...(out.get(r.lineRef) ?? []), Number(r.unitIndex)]);
  return out;
}

export type CodeHit = { kind: string; unit: BookUnit };

/** Whatever a code is (order, purchase, parcel in or out, barcode), the units it names, most recent first. */
export async function findUnitsByCode(db: BookDb, raw: string): Promise<CodeHit[]> {
  const codes = lookupCodes(raw);
  if (!codes.length) return [];
  const rows = await db.orderBookCode.findMany({ where: { code: { in: codes } }, include: { unit: true }, orderBy: { unit: { orderedAt: "desc" } }, take: 200 });
  const seen = new Set<string>();
  const out: CodeHit[] = [];
  for (const r of rows) {
    if (seen.has(r.unitId)) continue;
    seen.add(r.unitId);
    out.push({ kind: r.kind, unit: r.unit });
  }
  return out;
}

/**
 * Free search for the "we have a pair but no order" cases: order numbers, purchase references, parcel
 * numbers, barcodes, SKUs, the start of a model name, a customer. Several words all have to match.
 * Registry hits come first, then open units, then the most recent.
 */
export async function searchUnits(db: BookDb, raw: string, limit = 60): Promise<BookUnit[]> {
  const q = raw.trim();
  if (q.length < 2) return [];
  const words = q.split(/\s+/).filter(Boolean);
  const ci = (field: "productName" | "sku" | "customerName" | "orderRef" | "supplierRef" | "sizeLabel", w: string): Prisma.OrderBookUnitWhereInput => ({ [field]: { contains: w, mode: "insensitive" } });
  const forWord = (w: string): Prisma.OrderBookUnitWhereInput => {
    const digits = w.replace(/\D/g, "");
    return {
      OR: [
        ci("productName", w),
        ci("sku", w),
        ci("customerName", w),
        ci("orderRef", w),
        ci("supplierRef", w),
        ci("sizeLabel", w),
        { channelOrderId: { contains: w } },
        ...(digits.length >= 4 ? [{ gtin: { contains: digits } }, { tracking: { contains: digits } }, { outTracking: { contains: digits } }] : []),
      ],
    };
  };
  const [exact, fuzzy] = await Promise.all([
    findUnitsByCode(db, q),
    db.orderBookUnit.findMany({ where: { AND: words.map(forWord) }, orderBy: [{ orderedAt: "desc" }, { unitIndex: "asc" }], take: limit }),
  ]);
  const seen = new Set<string>();
  const out: BookUnit[] = [];
  const openFirst = [...fuzzy].sort((a, b) => Number(OPEN_STATES.includes(b.state as UnitState)) - Number(OPEN_STATES.includes(a.state as UnitState)));
  for (const u of [...exact.map((h) => h.unit), ...openFirst]) {
    if (seen.has(u.id)) continue;
    seen.add(u.id);
    out.push(u);
  }
  return out.slice(0, limit);
}

export type UnitHistory = BookUnit & { events: Prisma.OrderBookEventGetPayload<Record<string, never>>[] };

/** One line of an order with the history of each of its units. */
export async function historyOf(db: BookDb, where: { channel: Channel; lineRef: string } | { unitId: string }): Promise<UnitHistory[]> {
  return db.orderBookUnit.findMany({
    where: "unitId" in where ? { id: where.unitId } : { channel: where.channel, lineRef: where.lineRef },
    include: { events: { orderBy: { at: "asc" } } },
    orderBy: { unitIndex: "asc" },
  });
}

/** When the book was last written by a channel reading; null when it is empty. */
export async function lastSeenAt(db: BookDb): Promise<Date | null> {
  const r = await db.orderBookUnit.aggregate({ _max: { lastSeenAt: true } });
  return r._max.lastSeenAt ?? null;
}

/** The last reading of the channel read least recently: a channel whose write failed keeps the book "stale". */
export async function oldestChannelReadAt(db: BookDb): Promise<Date | null> {
  const rows = await db.orderBookUnit.groupBy({ by: ["channel"], _max: { lastSeenAt: true } });
  const times = rows.map((r) => r._max.lastSeenAt?.getTime() ?? 0);
  return times.length ? new Date(Math.min(...times)) : null;
}

/** Whether the tables exist on this installation (the migration may not have run yet). */
export async function bookTablesExist(db: BookDb): Promise<boolean> {
  const rows = await db.$queryRaw<{ ok: string | null }[]>`SELECT to_regclass('"OrderBookUnit"')::text AS ok`;
  return Boolean(rows[0]?.ok);
}
