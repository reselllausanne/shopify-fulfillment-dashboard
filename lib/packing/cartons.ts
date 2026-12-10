import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  conflictMessage,
  entryColumns,
  type PackingConflict,
  type PackingSessionEntry,
  type PackingStation,
  type PackingUnitRef,
  type SharedCartonEntry,
} from "./types";

/**
 * Open cartons, kept on the server so that every packing station sees the same ones.
 *
 * One open carton per station and site ("boxKey"); every station lists every open carton. A pair is in ONE open
 * carton across all stations: the database says so (partial unique indexes on the unit of the order line, the
 * shelf pair and the label barcode, see the migration 20261210210000_packing_cartons), this file turns the
 * refusal into a conflict that names the carton and the station holding the pair.
 *
 * Raw SQL on purpose: the partial indexes live in the migration only, and the code must keep working (answering
 * "unavailable") on an installation where the migration has not been applied yet.
 */

export type PackingDb = Pick<PrismaClient, "$queryRaw">;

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
  entry: (typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload) as PackingSessionEntry,
});

const ENTRY_COLUMNS = Prisma.sql`e."id", e."cartonId", e."channel", e."lineRef", e."unitIndex", e."unitId", e."labelCode", e."payload", e."addedByStation", e."addedAt",
  c."boxKey", c."label" AS "cartonLabel", c."createdByStation" AS "station", c."createdByLabel" AS "stationLabel"`;

export type OpenCartons = { available: true; entries: SharedCartonEntry[] } | { available: false };

/** Every pair of every open carton, oldest first. */
export async function listOpenEntries(db: PackingDb): Promise<OpenCartons> {
  const rows = await guarded(() =>
    db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:list */
      SELECT ${ENTRY_COLUMNS}
      FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
      WHERE e."closedAt" IS NULL
      ORDER BY e."addedAt" ASC, e."id" ASC`)
  );
  return rows === Unavailable ? { available: false } : { available: true, entries: rows.map(toShared) };
}

export type AddInput = {
  station: PackingStation;
  boxKey: string;
  boxLabel: string;
  entry: PackingSessionEntry;
};

export type AddResult =
  | { ok: true; entry: SharedCartonEntry }
  | { ok: false; reason: "CONFLICT"; conflict: PackingConflict }
  | { ok: false; reason: "UNAVAILABLE" };

/** The open carton of this station for this site; created on the first pair. */
async function openCartonId(db: PackingDb, input: AddInput, channel: string, orderKey: string | null): Promise<string> {
  const find = async () => {
    const found = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:carton-find */
      SELECT "id" FROM "PackingCarton"
      WHERE "channel" = ${channel} AND "boxKey" = ${input.boxKey} AND "createdByStation" = ${input.station.id} AND "closedAt" IS NULL
      LIMIT 1`);
    return found[0]?.id ?? null;
  };
  const existing = await find();
  if (existing) return existing;
  // A second tab of the same station may open it at the same moment: the partial unique index lets one win.
  await db.$queryRaw(Prisma.sql`/* packing:carton-open */
    INSERT INTO "PackingCarton" ("id", "channel", "boxKey", "label", "orderKey", "createdByStation", "createdByLabel", "updatedByStation", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${channel}, ${input.boxKey}, ${input.boxLabel}, ${orderKey}::text, ${input.station.id}, ${input.station.label}, ${input.station.id}, ${UTC_NOW}, ${UTC_NOW})
    ON CONFLICT DO NOTHING
    RETURNING "id"`);
  const created = await find();
  if (!created) throw new Error("Carton ouvert introuvable après sa création.");
  return created;
}

/** The open pair that blocks this one: the same shelf pair, the same label, the same unit of the same line. */
async function findBlocker(db: PackingDb, c: ReturnType<typeof entryColumns>, cartonId: string): Promise<PackingConflict | null> {
  const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:entry-blockers */
    SELECT ${ENTRY_COLUMNS}
    FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
    WHERE e."closedAt" IS NULL
      AND ((e."channel" = ${c.channel} AND e."lineRef" = ${c.lineRef} AND e."unitIndex" = ${c.unitIndex})
        OR e."unitId" = ${c.unitId}::text
        OR e."labelCode" = ${c.labelCode}::text)
    ORDER BY e."addedAt" ASC
    LIMIT 5`);
  if (!rows.length) return null;
  // The most specific reason first: the pair itself, then its label, then the unit of the line.
  const byKind = (r: EntryRow): PackingConflict["kind"] => (c.unitId && r.unitId === c.unitId ? "UNIT" : c.labelCode && r.labelCode === c.labelCode ? "LABEL" : "LINE_UNIT");
  const rank = { UNIT: 0, LABEL: 1, LINE_UNIT: 2 } as const;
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

/**
 * A pair enters this station's open carton. Refused (conflict) when any open carton, this station's or another's,
 * already holds the same unit of the line, the same shelf pair or the same label.
 */
export async function addEntry(db: PackingDb, input: AddInput): Promise<AddResult> {
  const cols = entryColumns(input.entry);
  if (!cols.lineRef) throw new Error("Ligne de commande manquante.");
  const done = await guarded(async (): Promise<AddResult> => {
    // Two rounds: a carton closed (or a blocker released) between our statements is met by the second one.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cartonId = await openCartonId(db, input, cols.channel, null);
      const inserted = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:entry-add */
        INSERT INTO "PackingCartonEntry" ("id", "cartonId", "channel", "orderKey", "lineRef", "unitIndex", "unitId", "labelCode", "payload", "addedByStation", "addedAt")
        SELECT ${randomUUID()}, c."id", ${cols.channel}, ${cols.orderKey || null}::text, ${cols.lineRef}, ${cols.unitIndex}::int, ${cols.unitId}::text, ${cols.labelCode}::text, ${JSON.stringify(input.entry)}::jsonb, ${input.station.id}, ${UTC_NOW}
        FROM "PackingCarton" c WHERE c."id" = ${cartonId} AND c."closedAt" IS NULL
        ON CONFLICT DO NOTHING
        RETURNING "id"`);
      if (inserted.length) {
        await db.$queryRaw(Prisma.sql`/* packing:carton-touch */
          UPDATE "PackingCarton" SET "updatedAt" = ${UTC_NOW}, "updatedByStation" = ${input.station.id} WHERE "id" = ${cartonId} RETURNING "id"`);
        const rows = await db.$queryRaw<EntryRow[]>(Prisma.sql`/* packing:entry-get */
          SELECT ${ENTRY_COLUMNS}
          FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId"
          WHERE e."id" = ${inserted[0].id}`);
        return { ok: true, entry: toShared(rows[0]) };
      }
      const conflict = await findBlocker(db, cols, cartonId);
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

/** A carton with no open pair left takes no more: the next pair of the station opens a new one. */
async function closeEmptyCartons(db: PackingDb, ids: string[], station: string): Promise<void> {
  await db.$queryRaw(Prisma.sql`/* packing:carton-close */
    UPDATE "PackingCarton" c SET "closedAt" = ${UTC_NOW}, "updatedAt" = ${UTC_NOW}, "updatedByStation" = ${station}
    WHERE c."closedAt" IS NULL AND c."id" = ANY(${ids}::text[])
      AND NOT EXISTS (SELECT 1 FROM "PackingCartonEntry" e WHERE e."cartonId" = c."id" AND e."closedAt" IS NULL)
    RETURNING c."id"`);
}

export type CloseInput = {
  station: PackingStation;
  /** The carton to close: its id, or this station's open carton of that site. */
  cartonId?: string | null;
  boxKey?: string | null;
  /** Only these pairs leave (the others stay open, e.g. after a partial failure); absent: every open pair. */
  refs?: PackingUnitRef[];
};

export type CloseResult = { available: true; released: number; closed: boolean } | { available: false };

/** "The carton is sent": its pairs are free of it, the carton takes no more. */
export async function closeCarton(db: PackingDb, input: CloseInput): Promise<CloseResult> {
  const done = await guarded(async () => {
    let cartonId = input.cartonId ?? null;
    if (!cartonId && input.boxKey) {
      const found = await db.$queryRaw<{ id: string }[]>(Prisma.sql`/* packing:carton-find */
        SELECT "id" FROM "PackingCarton"
        WHERE "channel" = ${"GALAXUS_WAREHOUSE"} AND "boxKey" = ${input.boxKey} AND "createdByStation" = ${input.station.id} AND "closedAt" IS NULL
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
