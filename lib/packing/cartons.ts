import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { conflictMessage, GALAXUS_BOX_CHANNEL, type CartonItem, type CartonKind, type PackingConflict, type PackingStation, type PackingUnitRef, type SharedCartonEntry } from "./types";

/**
 * Open cartons, kept on the server so that every packing station sees the same ones.
 *
 * Two kinds of carton in one table (see CartonKind): BOX, one per station and Galaxus site (pairs of many orders),
 * and ORDER, the parcel of one customer order (Shopify, Galaxus direct, Decathlon), open on ONE station at a time.
 * Every station lists every open carton. A pair is in ONE open carton across all stations: the database says so
 * (partial unique indexes on the unit of the order line, the shelf pair, the label barcode and, for ORDER, the
 * order itself; see the migration 20261210210000_packing_cartons), this file turns the refusal into a conflict
 * that names the carton and the station holding the pair.
 *
 * Raw SQL on purpose: the partial indexes live in the migration only, and the code must keep working (answering
 * "unavailable") on an installation where the migration has not been applied yet.
 */

type Queryable = Pick<PrismaClient, "$queryRaw">;

/** What the code needs of the database: raw queries, and (the real client) a transaction for the one place that must lock before it looks. */
export type PackingDb = Queryable & { $transaction?: <T>(run: (tx: Queryable) => Promise<T>) => Promise<T> };

/** Timestamps are written by the database, in UTC, like the other raw SQL of the application (TIMESTAMP(3) is naive). */
const UTC_NOW = Prisma.sql`(now() AT TIME ZONE 'UTC')`;

/** The tables are not there (migration not applied): the screens keep their cartons in the browser. */
export function isMissingTableError(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string; message?: string }; message?: string } | null;
  if (!e) return false;
  if (e.code === "P2021") return true;
  if (e.code === "P2010" && e.meta?.code === "42P01") return true;
  return /relation "?(public\.)?"?Packing(Carton|CartonEntry)"? does not exist|42P01/i.test(`${e.message ?? ""} ${e.meta?.message ?? ""}`);
}

const Unavailable = Symbol("packing-unavailable");

/** Runs a query block; a missing table becomes the Unavailable marker, any other error goes up. */
async function guarded<T>(run: () => Promise<T>): Promise<T | typeof Unavailable> {
  try {
    return await run();
  } catch (err) {
    if (isMissingTableError(err)) return Unavailable;
    throw err;
  }
}

type EntryRow = {
  id: string;
  cartonId: string;
  channel: string;
  lineRef: string;
  unitIndex: number;
  unitId: string | null;
  labelCode: string | null;
  payload: unknown;
  addedByStation: string;
  addedAt: Date | string;
  kind: CartonKind;
  boxKey: string;
  cartonLabel: string;
  station: string;
  stationLabel: string;
};

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

const toShared = (r: EntryRow): SharedCartonEntry => ({
  id: r.id,
  cartonId: r.cartonId,
  cartonLabel: r.cartonLabel,
  boxKey: r.boxKey,
  station: r.station,
  stationLabel: r.stationLabel,
  addedBy: r.addedByStation,
  addedAt: iso(r.addedAt),
  channel: r.channel,
  lineRef: r.lineRef,
  unitIndex: Number(r.unitIndex),
  unitId: r.unitId,
  labelCode: r.labelCode,
  kind: r.kind,
  payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
});

const ENTRY_COLUMNS = Prisma.sql`e."id", e."cartonId", e."channel", e."lineRef", e."unitIndex", e."unitId", e."labelCode", e."payload", e."addedByStation", e."addedAt",
  c."kind", c."boxKey", c."label" AS "cartonLabel", c."createdByStation" AS "station", c."createdByLabel" AS "stationLabel"`;

export type OpenCartons = { available: true; entries: SharedCartonEntry[] } | { available: false };

/** Every pair of every open carton (of one kind, when asked), oldest first. */
export async function listOpenEntries(db: PackingDb, kind: CartonKind | null = null): Promise<OpenCartons> {
  const rows = await guarded(() =>
    db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:list */
      SELECT ${ENTRY_COLUMNS}
      FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
      WHERE e."closedAt" IS NULL AND (${kind}::text IS NULL OR c."kind" = ${kind}::text)
      ORDER BY e."addedAt" ASC, e."id" ASC`)
  );
  return rows === Unavailable ? { available: false } : { available: true, entries: rows.map(toShared) };
}

export type AddInput = {
  station: PackingStation;
  item: CartonItem;
};

export type AddResult =
  | { ok: true; entry: SharedCartonEntry }
  | { ok: false; reason: "CONFLICT"; conflict: PackingConflict }
  | { ok: false; reason: "UNAVAILABLE" };

type OpenCarton = { id: string; label: string; station: string; stationLabel: string };

type CartonRow = { id: string; label: string; createdByStation: string; createdByLabel: string };
const cartonOf = (r: CartonRow): OpenCarton => ({ id: r.id, label: r.label, station: r.createdByStation, stationLabel: r.createdByLabel });

/**
 * The open carton a pair goes into. A BOX is this station's carton for the site. An ORDER is the order's parcel,
 * wherever it was opened: it may belong to another station (the caller then takes it over). Created on the first pair.
 */
async function openCarton(db: PackingDb, item: CartonItem, station: PackingStation): Promise<OpenCarton> {
  const find = async () => {
    const found = await db.$queryRaw<CartonRow[]>(Prisma.sql`/* packing:carton-find */
      SELECT "id", "label", "createdByStation", "createdByLabel" FROM "PackingCarton"
      WHERE "channel" = ${item.channel} AND "boxKey" = ${item.boxKey} AND "kind" = ${item.kind} AND "closedAt" IS NULL
        AND ("kind" = 'ORDER' OR "createdByStation" = ${station.id})
      LIMIT 1`);
    return found[0] ? cartonOf(found[0]) : null;
  };
  const existing = await find();
  if (existing) return existing;
  // A second tab (or station, for an order) may open it at the same moment: the partial unique index lets one win.
  await db.$queryRaw(Prisma.sql`/* packing:carton-open */
    INSERT INTO "PackingCarton" ("id", "channel", "boxKey", "kind", "label", "orderKey", "createdByStation", "createdByLabel", "updatedByStation", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${item.channel}, ${item.boxKey}, ${item.kind}, ${item.boxLabel}, ${item.orderKey}::text, ${station.id}, ${station.label}, ${station.id}, ${UTC_NOW}, ${UTC_NOW})
    ON CONFLICT DO NOTHING
    RETURNING "id"`);
  const created = await find();
  if (!created) throw new Error("Carton ouvert introuvable après sa création.");
  return created;
}

/** The open pair that blocks this one: the same shelf pair, the same label, the same unit of the same line. */
async function findBlocker(db: PackingDb, c: CartonItem, cartonId: string): Promise<PackingConflict | null> {
  const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:entry-blockers */
    SELECT ${ENTRY_COLUMNS}
    FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
    WHERE e."closedAt" IS NULL
      AND ((e."channel" = ${c.channel} AND e."lineRef" = ${c.lineRef} AND e."unitIndex" = ${c.unitIndex}::int)
        OR e."unitId" = ${c.unitId}::text
        OR e."labelCode" = ${c.labelCode}::text)
    ORDER BY e."addedAt" ASC
    LIMIT 5`);
  if (!rows.length) return null;
  // The most specific reason first: the pair itself, then its label, then the unit of the line.
  const byKind = (r: EntryRow): PackingConflict["kind"] => (c.unitId && r.unitId === c.unitId ? "UNIT" : c.labelCode && r.labelCode === c.labelCode ? "LABEL" : "LINE_UNIT");
  const rank = { UNIT: 0, LABEL: 1, LINE_UNIT: 2, ORDER: 3 } as const;
  const [first] = [...rows].sort((a, b) => rank[byKind(a)] - rank[byKind(b)]);
  const conflict: Omit<PackingConflict, "message"> = {
    kind: byKind(first),
    cartonId: first.cartonId,
    cartonLabel: first.cartonLabel,
    station: first.station,
    stationLabel: first.stationLabel,
    sameCarton: first.cartonId === cartonId,
  };
  return { ...conflict, message: conflictMessage(conflict, "fr") };
}

const conflictOf = (carton: OpenCarton, kind: PackingConflict["kind"], sameCarton: boolean): PackingConflict => {
  const conflict: Omit<PackingConflict, "message"> = { kind, cartonId: carton.id, cartonLabel: carton.label, station: carton.station, stationLabel: carton.stationLabel, sameCarton };
  return { ...conflict, message: conflictMessage(conflict, "fr") };
};

/**
 * A pair enters an open carton. Refused (conflict) when any open carton, this station's or another's, already
 * holds the same unit of the line, the same shelf pair or the same label. An order's parcel open on another station
 * is taken over by this one (never a refusal).
 */
export async function addEntry(db: PackingDb, input: AddInput): Promise<AddResult> {
  const { item, station } = input;
  if (!item.lineRef) throw new Error("Ligne de commande manquante.");
  const done = await guarded(async (): Promise<AddResult> => {
    // Three rounds: a carton closed (or a blocker released) between our statements is met by the next one.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const carton = await openCarton(db, item, station);
      // An order's parcel is not a lock: a pair not yet sent is free to be scanned at any station. The station that
      // scans it takes the parcel over (with what is already in it); only a Galaxus warehouse carton keeps its pairs.
      if (item.kind === "ORDER" && carton.station !== station.id) {
        await db.$queryRaw(Prisma.sql`/* packing:carton-takeover */
          UPDATE "PackingCarton" SET "createdByStation" = ${station.id}, "createdByLabel" = ${station.label}, "updatedByStation" = ${station.id}, "updatedAt" = ${UTC_NOW}
          WHERE "id" = ${carton.id} AND "closedAt" IS NULL
          RETURNING "id"`);
        carton.station = station.id;
        carton.stationLabel = station.label;
      }
      // FOR SHARE: a carton being closed at this very moment waits for this insert (or the insert sees it closed).
      const inserted = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:entry-add */
        INSERT INTO "PackingCartonEntry" ("id", "cartonId", "channel", "orderKey", "lineRef", "unitIndex", "unitId", "labelCode", "payload", "addedByStation", "addedAt")
        SELECT ${randomUUID()}, c."id", ${item.channel}, ${item.orderKey}::text, ${item.lineRef}, ${item.unitIndex}::int, ${item.unitId}::text, ${item.labelCode}::text, ${JSON.stringify(item.payload)}::jsonb, ${station.id}, ${UTC_NOW}
        FROM "PackingCarton" c WHERE c."id" = ${carton.id} AND c."closedAt" IS NULL
        FOR SHARE OF c
        ON CONFLICT DO NOTHING
        RETURNING "id"`);
      if (inserted.length) {
        await db.$queryRaw(Prisma.sql`/* packing:carton-touch */
          UPDATE "PackingCarton" SET "updatedAt" = ${UTC_NOW}, "updatedByStation" = ${station.id} WHERE "id" = ${carton.id} RETURNING "id"`);
        const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:entry-get */
          SELECT ${ENTRY_COLUMNS}
          FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
          WHERE e."id" = ${inserted[0].id}`);
        return { ok: true, entry: toShared(rows[0]) };
      }
      const conflict = await findBlocker(db, item, carton.id);
      // The same pair scanned again into its own order parcel: it is already there, nothing to refuse.
      if (conflict && item.kind === "ORDER" && conflict.sameCarton) {
        const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:entry-same */
          SELECT ${ENTRY_COLUMNS}
          FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
          WHERE e."cartonId" = ${carton.id} AND e."closedAt" IS NULL AND e."channel" = ${item.channel} AND e."lineRef" = ${item.lineRef} AND e."unitIndex" = ${item.unitIndex}::int
          LIMIT 1`);
        if (rows[0]) return { ok: true, entry: toShared(rows[0]) };
      }
      // A carton the refused pair would have opened stays empty: close it, or an empty order parcel would hold the order.
      await closeEmptyCartons(db, [carton.id], station.id);
      if (conflict) return { ok: false, reason: "CONFLICT", conflict };
    }
    throw new Error("Paire non ajoutée au carton : réessayer.");
  });
  return done === Unavailable ? { ok: false, reason: "UNAVAILABLE" } : done;
}

const REASON = { SHIPPED: "SHIPPED", REMOVED: "REMOVED" } as const;
export type ReleaseReason = keyof typeof REASON;

export type ReleaseResult = { available: true; released: number } | { available: false };

/** Pairs leave the open cartons: taken out by hand (REMOVED) or sent (SHIPPED). They are free again. */
export async function releaseEntries(db: PackingDb, input: { station: PackingStation; refs: PackingUnitRef[]; reason: ReleaseReason }): Promise<ReleaseResult> {
  const done = await guarded(async () => {
    const cartons = new Set<string>();
    let released = 0;
    for (const ref of input.refs) {
      const id = ref.id ?? null;
      const line = ref.lineRef ?? null;
      if (!id && !line) continue;
      const rows = await db.$queryRaw<{ id: string; cartonId: string }[]>(Prisma.sql`/* packing:entry-release */
        UPDATE "PackingCartonEntry" SET "closedAt" = ${UTC_NOW}, "closeReason" = ${REASON[input.reason]}
        WHERE "closedAt" IS NULL
          AND ("id" = ${id}::text OR ("channel" = ${ref.channel ?? "GALAXUS_WAREHOUSE"} AND "lineRef" = ${line}::text AND "unitIndex" = ${ref.unitIndex ?? 0}::int))
        RETURNING "id", "cartonId"`);
      for (const r of rows) cartons.add(r.cartonId);
      released += rows.length;
    }
    if (cartons.size) await closeEmptyCartons(db, [...cartons], input.station.id);
    return released;
  });
  return done === Unavailable ? { available: false } : { available: true, released: done };
}

/**
 * A carton with no open pair left takes no more: the next pair of the station opens a new one (and an order's parcel
 * no longer holds its order). The cartons are locked FIRST, in a statement of their own, and looked at after: a pair
 * being added (its statement holds the carton FOR SHARE) is then either in the database when this looks, or refused
 * the closed carton. One statement alone would judge "empty" on a snapshot taken before that pair was committed.
 */
async function closeEmptyCartons(db: PackingDb, ids: string[], station: string): Promise<void> {
  const close = async (q: Queryable) => {
    await q.$queryRaw(Prisma.sql`/* packing:carton-lock */
      SELECT "id" FROM "PackingCarton" WHERE "id" = ANY(${ids}::text[]) AND "closedAt" IS NULL ORDER BY "id" FOR UPDATE`);
    await q.$queryRaw(Prisma.sql`/* packing:carton-close */
      UPDATE "PackingCarton" c SET "closedAt" = ${UTC_NOW}, "updatedAt" = ${UTC_NOW}, "updatedByStation" = ${station}
      WHERE c."closedAt" IS NULL AND c."id" = ANY(${ids}::text[])
        AND NOT EXISTS (SELECT 1 FROM "PackingCartonEntry" e WHERE e."cartonId" = c."id" AND e."closedAt" IS NULL)
      RETURNING c."id"`);
  };
  if (db.$transaction) await db.$transaction(close);
  else await close(db);
}

export type CloseInput = {
  station: PackingStation;
  /** The carton to close: its id, or this station's open carton `boxKey` of this channel and kind. */
  cartonId?: string | null;
  boxKey?: string | null;
  channel?: string | null;
  kind?: CartonKind | null;
  /** Only these pairs leave (the others stay open, e.g. after a partial failure); absent: every open pair. */
  refs?: PackingUnitRef[];
};

export type CloseResult = { available: true; released: number; closed: boolean } | { available: false };

/** "The carton is sent": its pairs are free of it, the carton takes no more. */
export async function closeCarton(db: PackingDb, input: CloseInput): Promise<CloseResult> {
  const done = await guarded(async () => {
    let cartonId = input.cartonId ?? null;
    if (!cartonId && input.boxKey) {
      const found = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:carton-find-own */
        SELECT "id" FROM "PackingCarton"
        WHERE "channel" = ${input.channel || GALAXUS_BOX_CHANNEL} AND "boxKey" = ${input.boxKey} AND "kind" = ${input.kind || "BOX"}
          AND "createdByStation" = ${input.station.id} AND "closedAt" IS NULL
        LIMIT 1`);
      cartonId = found[0]?.id ?? null;
    }
    let released = 0;
    if (input.refs?.length) {
      const r = await releaseEntries(db, { station: input.station, refs: input.refs, reason: "SHIPPED" });
      released = r.available ? r.released : 0;
    } else if (cartonId) {
      const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:carton-release */
        UPDATE "PackingCartonEntry" SET "closedAt" = ${UTC_NOW}, "closeReason" = ${REASON.SHIPPED}
        WHERE "cartonId" = ${cartonId} AND "closedAt" IS NULL
        RETURNING "id"`);
      released = rows.length;
    }
    let closed = false;
    if (cartonId) {
      await closeEmptyCartons(db, [cartonId], input.station.id);
      const left = await db.$queryRaw<{ n: number | bigint }[]>(Prisma.sql`/* packing:carton-open-count */
        SELECT COUNT(*) AS "n" FROM "PackingCartonEntry" WHERE "cartonId" = ${cartonId} AND "closedAt" IS NULL`);
      closed = Number(left[0]?.n ?? 0) === 0;
    }
    return { released, closed };
  });
  return done === Unavailable ? { available: false } : { available: true, ...done };
}
