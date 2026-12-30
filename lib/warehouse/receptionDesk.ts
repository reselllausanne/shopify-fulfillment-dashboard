import { Prisma } from "@prisma/client";
import { createBatch, receiveUnit, type ReceiveUnitResult } from "./batches";
import type { WarehouseDb } from "./db";
import { conflict, invalid, notFound } from "./errors";
import type { OperationResult } from "./operations";
import { placeReturnedPair, type ReturnIntakeResult } from "./returnIntake";
import type { ActorContext, BoxCondition, OwnerKind, UnitCondition, UnitOrigin, UnitSummary } from "./types";
import { listUnits } from "./units";

/**
 * The reception desk: one scan field for everything that comes in without being a sale leaving.
 *   - a StockX parcel whose order is gone (surplus) goes to stock from the packing or reception screen;
 *   - a new pair (ours, or brought by a depositor) is checked, labelled and given a rack place;
 *   - the pairs received today are listed with their label and their place.
 * Server side of it: the batch of the day and the list (the surplus verdict itself is lib/warehouse/surplus.ts).
 */

const str = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

// ───────────────────────────── New pairs: the batch of the day ─────────────────────────────

export type DeskGrade = "A" | "B" | "C";

export type DeskReceiveInput = {
  opKey: string;
  siteId: string;
  itemId: string;
  ownerKind: Extract<OwnerKind, "OWN" | "PARTNER">;
  ownerPartnerId?: string | null;
  /** A = new, box good · B = new, box damaged or missing · C = worn or damaged. */
  grade: DeskGrade;
  boxCondition?: BoxCondition | null;
  note?: string | null;
  boxProfile?: string | null;
  print?: boolean;
};

export type DeskReceiveResult = ReceiveUnitResult & {
  batch: { id: string; reference: string };
  place: ReturnIntakeResult["place"];
  noRoom: ReturnIntakeResult["noRoom"];
};

/** The state fields a grade stands for. The letter is kept in the note: there is no grade column. */
export function gradeToState(grade: DeskGrade, box: BoxCondition | null | undefined): { condition: UnitCondition; boxCondition: BoxCondition } {
  const chosen = box && box !== "UNKNOWN" ? box : null;
  if (grade === "A") return { condition: "NEW", boxCondition: chosen ?? "GOOD" };
  if (grade === "B") return { condition: "NEW", boxCondition: chosen && chosen !== "GOOD" ? chosen : "DAMAGED" };
  return { condition: "USED", boxCondition: chosen ?? "UNKNOWN" };
}

const DESK_TITLE = "Réception du jour";

/** The receiving zone the desk puts pairs down on: the first active one of the site. */
async function receivingZone(db: WarehouseDb, siteId: string): Promise<{ id: string; code: string }> {
  const rows = await db.$queryRaw<{ id: string; code: string }[]>(Prisma.sql`
    SELECT "id", "code" FROM "WarehouseLocation"
    WHERE "siteId" = ${siteId} AND "kind" = 'RECEIVING' AND "status" = 'ACTIVE' AND "holdsUnits" = true ORDER BY "code" LIMIT 1`);
  if (!rows[0]) throw conflict("CONFLICT", "Aucune zone de réception active sur ce site : en créer une dans Emplacements.");
  return rows[0];
}

/**
 * One open reception batch per owner and per day (site's day), created the first time it is needed. A depositor's pairs
 * land in a « Dépôt » batch of their own, ours in a « Stock Resell » one: the batch carries the owner, the agreement and the
 * origin of every pair, and « Arrivages » lists it like any other.
 */
export async function deskBatchOfTheDay(
  db: WarehouseDb,
  input: { siteId: string; ownerKind: "OWN" | "PARTNER"; ownerPartnerId?: string | null },
  ctx: ActorContext
): Promise<{ id: string; reference: string; created: boolean }> {
  if (input.ownerKind === "PARTNER" && !input.ownerPartnerId) throw invalid("Choisir le déposant.");
  const flow = input.ownerKind === "PARTNER" ? "CONSIGNMENT" : "OWN_STOCK";
  const partnerId = input.ownerKind === "PARTNER" ? (input.ownerPartnerId as string) : null;
  // The same day in the site's own time zone (a batch opened at 23:50 is not today's at 00:10). `createdAt` is stored
  // in UTC without a zone: read as UTC first. Read as local time it gave yesterday's date for the first hours after
  // midnight, and every pair scanned then opened a batch of its own.
  const today = await db.$queryRaw<{ id: string; reference: string }[]>(Prisma.sql`
    SELECT b."id", b."reference" FROM "WarehouseBatch" b JOIN "WarehouseSite" s ON s."id" = b."siteId"
    WHERE b."siteId" = ${input.siteId} AND b."kind" = 'RECEIVING' AND b."status" = 'OPEN' AND b."flow" = ${flow}
      AND b."ownerKind" = ${input.ownerKind} AND b."ownerPartnerId" IS NOT DISTINCT FROM ${partnerId} AND b."title" = ${DESK_TITLE}
      AND (b."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE s."timezone")::date = (now() AT TIME ZONE s."timezone")::date
    ORDER BY b."createdAt" DESC LIMIT 1`);
  if (today[0]) return { id: today[0].id, reference: today[0].reference, created: false };
  const zone = await receivingZone(db, input.siteId);
  const batch = await createBatch(
    db,
    {
      siteId: input.siteId,
      kind: "RECEIVING",
      flow,
      title: DESK_TITLE,
      ownerKind: input.ownerKind,
      ownerPartnerId: input.ownerKind === "PARTNER" ? input.ownerPartnerId : null,
      receivingLocationId: zone.id,
      notes: "Ouvert par le poste Réception : paires apportées au comptoir, une par une.",
    },
    ctx
  );
  return { id: batch.id, reference: batch.reference, created: true };
}

/** One new pair at the desk: identified already (itemId), graded, labelled, put down in the receiving zone with its rack place reserved. */
export async function deskReceive(db: WarehouseDb, input: DeskReceiveInput, ctx: ActorContext): Promise<OperationResult<DeskReceiveResult>> {
  if (!["A", "B", "C"].includes(input.grade)) throw invalid("Grade A, B ou C requis.");
  const batch = await deskBatchOfTheDay(db, { siteId: input.siteId, ownerKind: input.ownerKind, ownerPartnerId: input.ownerPartnerId ?? null }, ctx);
  const state = gradeToState(input.grade, input.boxCondition ?? null);
  const note = [`Grade ${input.grade}`, str(input.note)].filter(Boolean).join(" · ");
  const received = await receiveUnit(
    db,
    {
      opKey: input.opKey,
      batchId: batch.id,
      itemId: input.itemId,
      condition: state.condition,
      boxCondition: state.boxCondition,
      conditionNote: note,
      boxProfile: input.boxProfile ?? null,
      print: input.print,
    },
    ctx
  );
  // A grade-A pair has a putaway task: reserve its level now so the screen can say where it goes.
  // The pair is recorded and its label queued from here on. A place that cannot be reserved this second (busy database)
  // must not turn the answer into « rien n'a été enregistré »: the desk would scan the box again and get a second pair.
  // Without a place the screen says so and Rangement proposes one.
  const placed =
    received.taskId && received.unit?.currentSiteId
      ? await placeReturnedPair(db, { siteId: received.unit.currentSiteId, unitId: received.unit.id, itemId: received.unit.itemId }, ctx).catch(() => ({ place: null, noRoom: null }))
      : { place: null, noRoom: null };
  return { ...received, batch: { id: batch.id, reference: batch.reference }, place: placed.place, noRoom: placed.noRoom };
}

// ───────────────────────────── Today at the desk ─────────────────────────────

export type ReceivedToday = UnitSummary & { place: { code: string; shortCode: string } | null };

const DESK_ORIGINS: UnitOrigin[] = ["RECOVERED", "CONSIGNMENT", "OWN_STOCK", "CUSTOMER_RETURN"];

/** Pairs that entered the stock today (site's day) through the desk flows, newest first, with their reserved place. */
export async function listReceivedToday(db: WarehouseDb, siteId: string): Promise<{ items: ReceivedToday[] }> {
  const site = await db.$queryRaw<{ start: Date }[]>(Prisma.sql`
    SELECT (date_trunc('day', now() AT TIME ZONE "timezone") AT TIME ZONE "timezone") AS "start" FROM "WarehouseSite" WHERE "id" = ${siteId}`);
  if (!site[0]) throw notFound("Site");
  const all = await listUnits(db, { siteId, originType: DESK_ORIGINS, receivedSince: site[0].start, limit: 150 });
  // A scan cancelled at the desk (« Scannée deux fois : annuler ») is no pair of the day.
  const items = all.items.filter((u) => !(u.presence === "OUT" && u.outReason === "OTHER"));
  if (!items.length) return { items: [] };
  const places = await db.$queryRaw<{ unitId: string; code: string; shortCode: string }[]>(Prisma.sql`
    SELECT t."unitId", l."code", l."shortCode" FROM "WarehousePutawayTask" t JOIN "WarehouseLocation" l ON l."id" = t."proposedLocationId"
    WHERE t."status" = 'RESERVED' AND t."unitId" IN (${Prisma.join(items.map((u) => u.id))})`);
  const byUnit = new Map(places.map((p) => [p.unitId, { code: p.code, shortCode: p.shortCode }]));
  return { items: items.map((u) => ({ ...u, place: byUnit.get(u.id) ?? null })) };
}
