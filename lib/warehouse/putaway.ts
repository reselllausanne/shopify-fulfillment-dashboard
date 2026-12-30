import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { getPutawayBacklog, type PutawayBacklog } from "./boxRules";
import { itemFamilyOnSite } from "./familyFilter";
import { BOXES_FAMILY, familyLabel, levelFamiliesFor } from "./productFamily";
import { reservationTtlMinutes } from "./config";
import { hasRoomSql, knownHoleSql } from "./levelRoom";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { WarehouseError, conflict, invalid, notFound } from "./errors";
import { openExceptionTx, resolveNotFoundTx } from "./exceptions";
import { assertWritesEnabled, runOperation, type OperationResult } from "./operations";
import { isStorageKind, type ActorContext, type LocationKind, type UnitSummary } from "./types";
import {
  applyUnitChangeTx,
  assertExpectedVersion,
  ensurePutawayTaskTx,
  getUnitSummary,
  lockCaseOfPieceTx,
  lockUnitTx,
  moveCaseTx,
  moveOccupancyTx,
  releaseActiveTaskTx,
  type UnitRow,
} from "./units";

/**
 * Directed putaway.
 *
 * Receiving creates a task; the pair is already in stock at a known temporary position.
 * A proposed destination is a RESERVATION of capacity, not a movement: the pair stays at its
 * last confirmed position until the operator scans the level, then the pair.
 *
 * Capacity = occupied + reserved, checked by the database at reservation time and again at
 * confirmation time (conditional UPDATE), so two stations never overbook the last place.
 */

type TaskRow = {
  id: string;
  unitId: string;
  siteId: string;
  batchId: string | null;
  cartLocationId: string | null;
  fromLocationId: string;
  proposedLocationId: string | null;
  status: "PENDING" | "RESERVED" | "DONE" | "CANCELLED";
  holdReason: string | null;
};

async function getActiveTaskTx(tx: WarehouseTx, unitId: string): Promise<TaskRow | null> {
  const rows = await tx.$queryRaw<TaskRow[]>(Prisma.sql`
    SELECT "id", "unitId", "siteId", "batchId", "cartLocationId", "fromLocationId", "proposedLocationId", "status", "holdReason"
    FROM "WarehousePutawayTask" WHERE "unitId" = ${unitId} AND "status" IN ('PENDING', 'RESERVED') FOR UPDATE`);
  return rows[0] ?? null;
}

export { ensurePutawayTaskTx };

type Slot = { id: string; code: string; shortCode: string };

/**
 * Atomically reserve one place on the first usable level, rack A first then in walk order (same variant first, where
 * its twins are or are going, then the same model: identical pieces end up together). The box format is NOT a filter (W-53): any box fits any level, the
 * format is only shown to the operator. The product family (W-54) IS a filter. Returns null when no level is free.
 */
async function reserveSlotTx(
  tx: WarehouseTx,
  input: { siteId: string; itemId: string; excludeLocationIds: string[]; asBox?: boolean }
): Promise<Slot | null> {
  // A box is put away as one, on a level reserved for boxes; a pair never goes on one (W-54).
  const family = input.asBox ? BOXES_FAMILY : await itemFamilyOnSite(tx, input.siteId, input.itemId);
  for (const levels of levelFamiliesFor(family)) {
    const slot = await reserveOnFamilyTx(tx, { ...input, family: levels });
    if (slot) return slot;
  }
  return null;
}

/** The same choice among the levels of one family. */
async function reserveOnFamilyTx(tx: WarehouseTx, input: { siteId: string; itemId: string; excludeLocationIds: string[]; family: string }): Promise<Slot | null> {
  const exclude = input.excludeLocationIds.length
    ? Prisma.sql`AND l."id" NOT IN (${Prisma.join(input.excludeLocationIds)})`
    : Prisma.empty;
  // Room = the size a person gave, else (shoe levels) the size of the biggest level of the row; a level nobody sized at
  // all stays open until someone says it is full: see levelRoom.ts.
  const free = Prisma.sql`
    l."productFamily" = ${input.family} AND l."siteId" = ${input.siteId} AND l."holdsUnits" = true AND l."status" = 'ACTIVE' AND l."kind" = 'LEVEL'
    AND ${hasRoomSql("l")} AND l."manuallyFull" = false ${exclude}`;
  const reserve = async (candidate: Prisma.Sql, skipLocked: boolean) =>
    tx.$queryRaw<Slot[]>(Prisma.sql`
      UPDATE "WarehouseLocation" w SET "reservedCount" = w."reservedCount" + 1, "updatedAt" = now()
      WHERE w."id" = (${candidate} FOR UPDATE OF l ${skipLocked ? Prisma.sql`SKIP LOCKED` : Prisma.empty})
        AND w."status" = 'ACTIVE' AND w."manuallyFull" = false AND ${hasRoomSql("w")}
      RETURNING w."id", w."code", w."shortCode"`);

  // A place a pair left (sold, moved) comes first: it is known for sure, the room of a level is only estimated.
  // Then rack by rack, the first rack (A) first: every rack restarts its walk numbers at 10101, so the walk sequence alone
  // would send a pair to the first level of the last rack (C-01-01-1) while a hole waits on rack B.
  // A level already holding pairs comes before an empty level.
  const order = Prisma.sql`(NOT ${knownHoleSql("l")}), (l."occupiedCount" = 0), l."sector" NULLS LAST, l."walkSequence", l."code"`;
  // Where its twins already are, or are going (a pair still waiting on the table holds its reserved place):
  // four identical bags received together end up on one level, not three.
  const twinsOf = (items: Prisma.Sql) => Prisma.sql`
    SELECT u."currentLocationId" FROM "WarehouseUnit" u
    WHERE u."itemId" IN (${items}) AND u."presence" = 'PRESENT' AND u."currentSiteId" = ${input.siteId} AND u."currentLocationId" IS NOT NULL
    UNION
    SELECT t."proposedLocationId" FROM "WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    WHERE u."itemId" IN (${items}) AND t."status" = 'RESERVED' AND t."siteId" = ${input.siteId} AND t."proposedLocationId" IS NOT NULL`;
  const sameItem = Prisma.sql`
    SELECT l."id" FROM "WarehouseLocation" l
    WHERE ${free} AND l."id" IN (${twinsOf(Prisma.sql`${input.itemId}`)})
    ORDER BY ${order} LIMIT 1`;
  // Then the same model in another size or under another reference (same style code): only an order, never more room.
  const sameModel = Prisma.sql`
    SELECT l."id" FROM "WarehouseLocation" l
    WHERE ${free} AND l."id" IN (${twinsOf(Prisma.sql`
      SELECT o."id" FROM "WarehouseItem" o, "WarehouseItem" me
      WHERE me."id" = ${input.itemId} AND length(btrim(coalesce(me."styleCode", ''))) >= 4
        AND upper(btrim(o."styleCode")) = upper(btrim(me."styleCode")) AND o."id" <> me."id"`)})
    ORDER BY ${order} LIMIT 1`;
  const anyLevel = Prisma.sql`
    SELECT l."id" FROM "WarehouseLocation" l WHERE ${free} ORDER BY ${order} LIMIT 1`;

  for (const [candidate, skipLocked] of [
    [sameItem, true],
    [sameModel, true],
    [anyLevel, true],
    // Every free level may be momentarily locked by the other station: wait for the first one instead of giving up.
    [anyLevel, false],
  ] as const) {
    const rows = await reserve(candidate, skipLocked);
    if (rows[0]) return rows[0];
  }
  return null;
}

/** The piece carries its box's putaway task: it is in an active box standing where the piece stands. */
async function isBoxCarrierTx(tx: WarehouseTx, unitId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT 1 AS "n" FROM "WarehouseUnit" u JOIN "WarehouseCase" c ON c."id" = u."caseId"
    WHERE u."id" = ${unitId} AND u."presence" = 'PRESENT' AND c."status" = 'ACTIVE' AND c."locationId" = u."currentLocationId"`);
  return rows.length > 0;
}

async function reserveForTaskTx(
  tx: WarehouseTx,
  task: Pick<TaskRow, "id" | "siteId" | "unitId">,
  itemId: string,
  opts: { excludeLocationIds?: string[] }
): Promise<Slot | null> {
  const slot = await reserveSlotTx(tx, {
    siteId: task.siteId,
    itemId,
    excludeLocationIds: opts.excludeLocationIds ?? [],
    asBox: await isBoxCarrierTx(tx, task.unitId),
  });
  if (!slot) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehousePutawayTask" SET "holdReason" = 'NO_SLOT', "updatedAt" = now() WHERE "id" = ${task.id}`);
    return null;
  }
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehousePutawayTask"
    SET "status" = 'RESERVED', "proposedLocationId" = ${slot.id}, "reservedAt" = now(),
        "reservationExpiresAt" = now() + make_interval(mins => ${reservationTtlMinutes()}::int), "holdReason" = NULL, "updatedAt" = now()
    WHERE "id" = ${task.id}`);
  return slot;
}

/** Put a RESERVED task back to PENDING and free its place. */
async function unreserveTaskTx(tx: WarehouseTx, task: Pick<TaskRow, "id" | "proposedLocationId" | "status">, holdReason: string): Promise<void> {
  if (task.status !== "RESERVED") return;
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehousePutawayTask"
    SET "status" = 'PENDING', "proposedLocationId" = NULL, "reservedAt" = NULL, "reservationExpiresAt" = NULL,
        "holdReason" = ${holdReason}, "updatedAt" = now()
    WHERE "id" = ${task.id}`);
  if (task.proposedLocationId) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "reservedCount" = GREATEST("reservedCount" - 1, 0), "updatedAt" = now()
      WHERE "id" = ${task.proposedLocationId}`);
  }
}

/**
 * Abandoned reservations give their place back; the task returns to PENDING and the pair stays
 * exactly where it was last confirmed (an expired reservation never makes a pair disappear).
 */
export async function expireReservations(db: WarehouseDb, siteId?: string): Promise<{ expired: number }> {
  return withTx(db, async (tx) => {
    const tasks = await tx.$queryRaw<{ id: string; proposedLocationId: string | null; status: "RESERVED" }[]>(Prisma.sql`
      SELECT "id", "proposedLocationId", "status" FROM "WarehousePutawayTask"
      WHERE "status" = 'RESERVED' AND "reservationExpiresAt" < now() ${siteId ? Prisma.sql`AND "siteId" = ${siteId}` : Prisma.empty}
      ORDER BY "id" LIMIT 500 FOR UPDATE SKIP LOCKED`);
    for (const t of tasks) await unreserveTaskTx(tx, t, "RESERVATION_EXPIRED");
    return { expired: tasks.length };
  });
}

export type PutawayTaskView = {
  taskId: string;
  status: "PENDING" | "RESERVED";
  holdReason: string | null;
  batchId: string | null;
  batchReference: string | null;
  fromLocationCode: string;
  fromLocationKind: LocationKind;
  proposedLocationId: string | null;
  proposedLocationCode: string | null;
  proposedLocationShortCode: string | null;
  proposedWalkSequence: number | null;
  reservationExpiresAt: string | null;
  createdAt: string;
  unit: Pick<UnitSummary, "id" | "labelCode" | "shortRef" | "itemName" | "itemBrand" | "itemSizeLabel" | "itemStyleCode" | "itemImageUrl" | "ownerKind" | "ownerName" | "qcState" | "boxProfile">;
};

export type PutawayScope = { siteId: string; batchId?: string | null; cartLocationId?: string | null; fromLocationId?: string | null };

function scopeSql(scope: PutawayScope): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`t."siteId" = ${scope.siteId}`, Prisma.sql`t."status" IN ('PENDING', 'RESERVED')`];
  if (scope.batchId) parts.push(Prisma.sql`t."batchId" = ${scope.batchId}`);
  // A zone tile (cart or receiving zone) covers the pairs sitting there: cart tasks carry
  // cartLocationId, pairs landed on a receiving zone (returns, stock-take) only fromLocationId.
  if (scope.cartLocationId) parts.push(Prisma.sql`COALESCE(t."cartLocationId", t."fromLocationId") = ${scope.cartLocationId}`);
  if (scope.fromLocationId) parts.push(Prisma.sql`t."fromLocationId" = ${scope.fromLocationId}`);
  return Prisma.join(parts, " AND ");
}

/**
 * Putaway queue for a site / batch / cart, grouped by destination in walk order (row → rack →
 * level); tasks still waiting for a proposal come last.
 */
export async function listPutawayQueue(
  conn: WarehouseConn,
  scope: PutawayScope & { limit?: number }
): Promise<{ tasks: PutawayTaskView[]; counts: { total: number; reserved: number; pending: number; blocked: number }; backlog: PutawayBacklog }> {
  const limit = Math.min(500, Math.max(1, scope.limit ?? 200));
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT t."id" AS "taskId", t."status", t."holdReason", t."batchId", b."reference" AS "batchReference",
           fl."code" AS "fromLocationCode", fl."kind" AS "fromLocationKind",
           t."proposedLocationId", pl."code" AS "proposedLocationCode", pl."shortCode" AS "proposedLocationShortCode",
           pl."walkSequence" AS "proposedWalkSequence", t."reservationExpiresAt", t."createdAt",
           u."id", u."labelCode", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
           i."styleCode" AS "itemStyleCode", i."imageUrl" AS "itemImageUrl", u."ownerKind", p."name" AS "ownerName", u."qcState", u."boxProfile"
    FROM "WarehousePutawayTask" t
    JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    JOIN "WarehouseLocation" fl ON fl."id" = t."fromLocationId"
    LEFT JOIN "WarehouseLocation" pl ON pl."id" = t."proposedLocationId"
    LEFT JOIN "WarehouseBatch" b ON b."id" = t."batchId"
    LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
    WHERE ${scopeSql(scope)}
    ORDER BY (t."proposedLocationId" IS NULL), pl."walkSequence", pl."code", t."createdAt", t."id"
    LIMIT ${limit}`);
  const counts = await conn.$queryRaw<{ total: number; reserved: number; pending: number; blocked: number }[]>(Prisma.sql`
    SELECT count(*)::int AS "total",
           count(*) FILTER (WHERE t."status" = 'RESERVED')::int AS "reserved",
           count(*) FILTER (WHERE t."status" = 'PENDING')::int AS "pending",
           count(*) FILTER (WHERE t."status" = 'PENDING' AND t."holdReason" IS NOT NULL)::int AS "blocked"
    FROM "WarehousePutawayTask" t WHERE ${scopeSql(scope)}`);
  return {
    tasks: rows.map((r) => ({
      taskId: r.taskId,
      status: r.status,
      holdReason: r.holdReason,
      batchId: r.batchId,
      batchReference: r.batchReference,
      fromLocationCode: r.fromLocationCode,
      fromLocationKind: r.fromLocationKind,
      proposedLocationId: r.proposedLocationId,
      proposedLocationCode: r.proposedLocationCode,
      proposedLocationShortCode: r.proposedLocationShortCode,
      proposedWalkSequence: r.proposedWalkSequence,
      reservationExpiresAt: r.reservationExpiresAt ? new Date(r.reservationExpiresAt).toISOString() : null,
      createdAt: new Date(r.createdAt).toISOString(),
      unit: {
        id: r.id,
        labelCode: r.labelCode,
        shortRef: `${r.id.slice(0, 4)}-${r.id.slice(4, 8)}`.toUpperCase(),
        itemName: r.itemName,
        itemBrand: r.itemBrand,
        itemSizeLabel: r.itemSizeLabel,
        itemStyleCode: r.itemStyleCode,
        itemImageUrl: r.itemImageUrl,
        ownerKind: r.ownerKind,
        ownerName: r.ownerName,
        qcState: r.qcState,
        boxProfile: r.boxProfile,
      },
    })),
    counts: counts[0],
    backlog: await getPutawayBacklog(conn, scope.siteId),
  };
}

/**
 * "Lancer le rangement": propose (reserve) a destination for the pending tasks of the scope.
 * Safe to call again — already reserved tasks are untouched, expired ones are refreshed.
 * Each task is reserved in its own short transaction (no long lock across the whole cart).
 */
export async function proposeDestinations(
  db: WarehouseDb,
  input: PutawayScope & { unitIds?: string[]; limit?: number },
  _ctx: ActorContext
): Promise<{ reserved: number; noSlot: number; remainingPending: number }> {
  assertWritesEnabled();
  await expireReservations(db, input.siteId);
  const limit = Math.min(500, Math.max(1, input.limit ?? 200));
  const pending = await db.$queryRaw<{ id: string; unitId: string }[]>(Prisma.sql`
    SELECT t."id", t."unitId" FROM "WarehousePutawayTask" t
    WHERE ${scopeSql(input)} AND t."status" = 'PENDING'
      ${input.unitIds?.length ? Prisma.sql`AND t."unitId" IN (${Prisma.join(input.unitIds)})` : Prisma.empty}
    ORDER BY t."createdAt", t."id" LIMIT ${limit}`);
  let reserved = 0;
  let noSlot = 0;
  // W-53: the box format is not a filter, so « no free level » is one verdict for the whole queue: the first box that
  // finds nothing means the site is full, and the boxes behind it get the same answer without re-scanning every level.
  const fullFamilies = new Set<string>(); // W-54: one verdict per product family
  for (const p of pending) {
    const slot = await withTx(db, async (tx) => {
      const unit = await lockUnitTx(tx, p.unitId);
      const task = await getActiveTaskTx(tx, p.unitId);
      if (!task || task.id !== p.id || task.status !== "PENDING") return "SKIP" as const;
      if (unit.presence !== "PRESENT" || unit.qcState === "QUARANTINE") return "SKIP" as const;
      const family = (await isBoxCarrierTx(tx, unit.id)) ? BOXES_FAMILY : await itemFamilyOnSite(tx, input.siteId, unit.itemId);
      if (fullFamilies.has(family)) {
        await tx.$executeRaw(Prisma.sql`UPDATE "WarehousePutawayTask" SET "holdReason" = 'NO_SLOT', "updatedAt" = now() WHERE "id" = ${task.id}`);
        return "NO_ROOM" as const;
      }
      const got = await reserveForTaskTx(tx, task, unit.itemId, {});
      if (!got) fullFamilies.add(family);
      return got;
    });
    if (slot === "SKIP") continue;
    if (slot === "NO_ROOM") {
      noSlot += 1;
      continue;
    }
    if (slot) reserved += 1;
    else noSlot += 1;
  }
  const remaining = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehousePutawayTask" t WHERE ${scopeSql(input)} AND t."status" = 'PENDING'`);
  return { reserved, noSlot, remainingPending: remaining[0].n };
}

type LocRow = { id: string; siteId: string; code: string; shortCode: string; kind: LocationKind; holdsUnits: boolean; status: string; sizeProfile: string; productFamily: string };

async function getLocTx(tx: WarehouseTx, locationId: string): Promise<LocRow> {
  const rows = await tx.$queryRaw<LocRow[]>(Prisma.sql`
    SELECT "id", "siteId", "code", "shortCode", "kind", "holdsUnits", "status", "sizeProfile", "productFamily" FROM "WarehouseLocation" WHERE "id" = ${locationId}`);
  if (!rows[0]) throw notFound("Emplacement", { locationId });
  return rows[0];
}

/**
 * W-53 — the box format never blocks a placement. Any box goes on any level; the format stays visible on the box and on
 * the level so the operator can group them by eye, and « Plein » (manual) is how a level that looks full is closed.
 * `acceptProfileMismatch` is kept on the input so older screens that still send it stay valid; it does nothing.
 */

/** W-54: a rack level only takes its own product family. Storage zones, carts and other positions take anything. */
async function assertFamilyFits(tx: WarehouseTx, loc: LocRow, itemId: string, asBox = false): Promise<void> {
  if (loc.kind !== "LEVEL") return;
  if (asBox) {
    if (loc.productFamily === BOXES_FAMILY) return;
    throw conflict("FAMILY_MISMATCH", `${loc.shortCode} n'est pas un niveau de boîtes : une boîte se range sur un niveau « Boîtes » (Emplacements › Type de rack).`, {
      locationFamily: loc.productFamily,
      itemFamily: BOXES_FAMILY,
    });
  }
  const family = await itemFamilyOnSite(tx, loc.siteId, itemId);
  if ((levelFamiliesFor(family) as string[]).includes(loc.productFamily)) return;
  throw conflict("FAMILY_MISMATCH", `${loc.shortCode} est réservé à « ${familyLabel(loc.productFamily)} » : cet article va dans « ${familyLabel(family)} ».`, {
    locationFamily: loc.productFamily,
    itemFamily: family,
  });
}

export type ConfirmPutawayResult = {
  result: "MOVED" | "ALREADY_THERE";
  unit: UnitSummary;
  locationCode: string;
  /** True when the pair was planned elsewhere and the operator confirmed the deviation. */
  deviated: boolean;
  remainingInScope: number;
  /** Other pieces of the same box moved with it (0 for a single pair). */
  boxPieces?: number;
};

/**
 * The operator stands at a level (already scanned) and scans a pair placed there.
 *
 *  - pair already recorded at this level → ALREADY_THERE, no movement (scanning twice is harmless);
 *  - pair reserved for this level → reservation becomes occupation;
 *  - pair reserved for ANOTHER level → DESTINATION_MISMATCH unless `acceptMismatch` (the old
 *    place is released, the real level is checked for capacity);
 *  - level full or blocked → LEVEL_FULL / LOCATION_NOT_USABLE: nothing moves, the pair stays at
 *    its last real position and the task can be reassigned.
 */
export async function confirmPutaway(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; locationId: string; acceptMismatch?: boolean; acceptProfileMismatch?: boolean; acceptManualFull?: boolean; expectedVersion?: number | null; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<ConfirmPutawayResult>> {
  return runOperation(db, { opKey: input.opKey, kind: "PUTAWAY_CONFIRM", request: input, ctx, timeoutMs: 120_000 }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    // A piece scanned in its box puts the whole box away: the box's one place moves, its pieces follow.
    const box = await lockCaseOfPieceTx(tx, unit);
    const loc = await getLocTx(tx, input.locationId);
    const task = await getActiveTaskTx(tx, unit.id);
    const remaining = async () => {
      const r = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehousePutawayTask"
        WHERE "siteId" = ${loc.siteId} AND "status" IN ('PENDING', 'RESERVED')
          ${task?.batchId ? Prisma.sql`AND "batchId" = ${task.batchId}` : Prisma.empty}`);
      return r[0].n;
    };

    if (unit.presence === "PRESENT" && unit.currentLocationId === loc.id) {
      return { result: "ALREADY_THERE" as const, unit: await getUnitSummary(tx, unit.id), locationCode: loc.code, deviated: false, remainingInScope: await remaining() };
    }
    if (unit.presence !== "PRESENT") {
      throw conflict("UNIT_NOT_PRESENT", presenceMessage(unit), { presence: unit.presence });
    }
    if (unit.currentSiteId !== loc.siteId) {
      throw conflict("SITE_MISMATCH", "Cette paire est enregistrée sur un autre site : passer par un transfert entre sites.", {
        unitSiteId: unit.currentSiteId,
      });
    }
    if (!isStorageKind(loc.kind)) {
      throw conflict("WRONG_CODE_TYPE", `${loc.code} n'est ni un niveau de rayonnage ni une zone de stockage. Pour un chariot ou une autre zone, utiliser « Déplacer ».`);
    }
    if (unit.qcState === "QUARANTINE") {
      throw conflict("UNIT_STATE_CONFLICT", "Paire en quarantaine : elle ne se range pas en rayon avant décision.");
    }

    await assertFamilyFits(tx, loc, unit.itemId, Boolean(box));

    let consume = false;
    let deviated = false;
    if (task?.status === "RESERVED" && task.proposedLocationId === loc.id) {
      consume = true;
    } else if (task?.status === "RESERVED" && task.proposedLocationId) {
      if (!input.acceptMismatch) {
        const planned = await getLocTx(tx, task.proposedLocationId);
        throw conflict(
          "DESTINATION_MISMATCH",
          `Cette paire est prévue en ${planned.shortCode} (${planned.code}). Confirmer l'écart pour la ranger en ${loc.shortCode}.`,
          { plannedLocationId: planned.id, plannedCode: planned.code, plannedShortCode: planned.shortCode, scannedCode: loc.code }
        );
      }
      await unreserveTaskTx(tx, task, "DEVIATED");
      deviated = true;
    }

    const closeTask = async () => {
      if (!task) return;
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehousePutawayTask"
        SET "status" = 'DONE', "confirmedLocationId" = ${loc.id}, "confirmedAt" = now(), "operatorId" = ${ctx.operatorId ?? null},
            "holdReason" = NULL, "updatedAt" = now()
        WHERE "id" = ${task.id}`);
    };
    if (box) {
      const { pieces } = await moveCaseTx(
        tx,
        box,
        loc,
        {
          movement: { type: "PUTAWAY", taskId: task?.id ?? null, batchId: task?.batchId ?? null, note: input.note, changes: deviated ? { deviatedFrom: task?.proposedLocationId } : null },
          consumeReservation: consume,
          acceptManualFull: input.acceptManualFull,
          taskUnitId: unit.id,
        },
        ctx,
        input.opKey
      );
      await closeTask();
      return { result: "MOVED" as const, unit: await getUnitSummary(tx, unit.id), locationCode: loc.code, deviated, remainingInScope: await remaining(), boxPieces: Math.max(pieces.length - 1, 0) };
    }

    await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: loc.id, consumeReservation: consume, acceptManualFull: input.acceptManualFull, unitId: unit.id });
    await closeTask();
    await applyUnitChangeTx(
      tx,
      unit,
      { currentLocationId: loc.id, currentSiteId: loc.siteId },
      {
        type: "PUTAWAY",
        taskId: task?.id ?? null,
        batchId: task?.batchId ?? null,
        note: input.note,
        changes: deviated ? { deviatedFrom: task?.proposedLocationId } : null,
      },
      ctx,
      input.opKey
    );
    return { result: "MOVED" as const, unit: await getUnitSummary(tx, unit.id), locationCode: loc.code, deviated, remainingInScope: await remaining(), boxPieces: 0 };
  });
}

function presenceMessage(unit: UnitRow): string {
  switch (unit.presence) {
    case "IN_TRANSIT":
      return "Paire en transit entre sites : la réceptionner sur le transfert avant de la ranger.";
    case "MISSING":
      return "Paire déclarée introuvable : utiliser « Paire retrouvée » pour la remettre à une adresse.";
    case "OUT":
      return "Paire sortie du stock : une rentrée passe par un retour ou une entrée validée, pas par un rangement.";
    default:
      return "Paire détenue par un tiers : confirmer son retour avant de la ranger.";
  }
}

export type RelocateResult = { result: "MOVED" | "ALREADY_THERE"; unit: UnitSummary; taskId: string | null; overCapacity: boolean };

/**
 * Explicit move of a known pair to any position (cart, receiving, level, quarantine, returns,
 * packing) — also the "pair found again" gesture for a MISSING pair.
 *
 *  - to a cart / receiving zone: the putaway task follows the pair (start point updated);
 *  - to a level by hand: the pending task is cancelled and its reserved place released (A34);
 *  - to quarantine: control state → QUARANTINE, sale blocked;
 *  - leaving a level, or `force` (record reality on a full / blocked position), needs a reason.
 */
export async function relocateUnit(
  db: WarehouseDb,
  input: {
    opKey: string;
    unitId: string;
    toLocationId: string;
    reason?: string | null;
    force?: boolean;
    acceptProfileMismatch?: boolean;
    acceptManualFull?: boolean;
    expectedVersion?: number | null;
    note?: string | null;
    /** Piece of a box: move this piece only (the rest of the box stays). */
    pieceOnly?: boolean;
  },
  ctx: ActorContext
): Promise<OperationResult<RelocateResult>> {
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_RELOCATE", request: input, ctx, timeoutMs: 120_000 }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    // A piece scanned in its box moves the whole box, unless that one piece is taken out of it on purpose.
    const box = input.pieceOnly ? null : await lockCaseOfPieceTx(tx, unit);
    const loc = await getLocTx(tx, input.toLocationId);
    if (unit.presence === "PRESENT" && unit.currentLocationId === loc.id) {
      return { result: "ALREADY_THERE" as const, unit: await getUnitSummary(tx, unit.id), taskId: null, overCapacity: false };
    }
    const found = unit.presence === "MISSING";
    if (unit.presence !== "PRESENT" && !found) throw conflict("UNIT_NOT_PRESENT", presenceMessage(unit), { presence: unit.presence });
    if (unit.currentSiteId && unit.currentSiteId !== loc.siteId) {
      throw conflict("SITE_MISMATCH", "Changement de site : passer par un transfert entre sites.");
    }
    if (!loc.holdsUnits) throw conflict("LOCATION_NOT_USABLE", `${loc.code} est un repère de structure, pas un emplacement de paires.`);

    const fromKind = unit.currentLocationId ? (await getLocTx(tx, unit.currentLocationId)).kind : null;
    const reason = String(input.reason ?? "").trim();
    if ((isStorageKind(fromKind) || input.force || found) && reason.length < 3) {
      throw invalid(found ? "Motif requis : où et comment la paire a été retrouvée." : "Motif requis pour sortir une paire de son niveau ou forcer une position.");
    }

    if (!input.force) await assertFamilyFits(tx, loc, unit.itemId, Boolean(box));

    const temporary = loc.kind === "RECEIVING" || loc.kind === "CART";
    let taskId: string | null = null;
    if (!temporary) await releaseActiveTaskTx(tx, unit.id, isStorageKind(loc.kind) ? "MANUAL_MOVE" : `MOVED_TO_${loc.kind}`);
    const quarantine = loc.kind === "QUARANTINE";

    if (box) {
      const { overCapacity } = await moveCaseTx(
        tx,
        box,
        loc,
        {
          movement: { type: "RELOCATE", reason: reason || null, note: input.note },
          force: Boolean(input.force),
          acceptManualFull: input.acceptManualFull,
          quarantine,
          taskUnitId: temporary ? unit.id : null,
        },
        ctx,
        input.opKey
      );
      // Left on a cart or at the reception desk, the box still has to be put away (as one).
      if (temporary && !quarantine && unit.qcState !== "QUARANTINE") {
        taskId = await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: loc.siteId, batchId: unit.originBatchId, fromLocationId: loc.id, fromKind: loc.kind }, ctx);
      }
      return { result: "MOVED" as const, unit: await getUnitSummary(tx, unit.id), taskId, overCapacity };
    }

    const { overCapacity } = await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: loc.id, force: Boolean(input.force), acceptManualFull: input.acceptManualFull, unitId: unit.id });
    await applyUnitChangeTx(
      tx,
      unit,
      {
        presence: "PRESENT",
        currentLocationId: loc.id,
        currentSiteId: loc.siteId,
        ...(quarantine ? { qcState: "QUARANTINE" as const, saleState: "BLOCKED" as const } : {}),
      },
      {
        type: found ? "FOUND" : "RELOCATE",
        reason: reason || null,
        note: input.note,
        changes: input.force ? { forced: true, overCapacity } : null,
      },
      ctx,
      input.opKey
    );
    // Found again: its « introuvable » alert closes, or the list keeps sending someone after a pair that is on its shelf.
    if (found) await resolveNotFoundTx(tx, unit.id, "Retrouvée", reason || null);
    if (temporary && !quarantine && unit.qcState !== "QUARANTINE") {
      taskId = await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: loc.siteId, batchId: unit.originBatchId, fromLocationId: loc.id, fromKind: loc.kind }, ctx);
    }
    // The operator scanned the pair onto this level. A number lower than the shelf is not an exception:
    // the scan is the stock. « Plein » is how a level that looks full is closed to new proposals.
    return { result: "MOVED" as const, unit: await getUnitSummary(tx, unit.id), taskId, overCapacity };
  });
}

/**
 * Release the proposed place of a pair and propose the next usable level (the previous one is
 * excluded). The pair itself does not move.
 */
export async function reassignPutaway(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; reason: string },
  ctx: ActorContext
): Promise<OperationResult<{ unitId: string; proposedLocationCode: string | null; proposedLocationShortCode: string | null; noSlot: boolean }>> {
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) throw invalid("Motif requis pour réaffecter une place.");
  return runOperation(db, { opKey: input.opKey, kind: "PUTAWAY_REASSIGN", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    const task = await getActiveTaskTx(tx, unit.id);
    if (!task) throw conflict("UNIT_STATE_CONFLICT", "Aucune tâche de rangement active pour cette paire.");
    const previous = task.proposedLocationId;
    await unreserveTaskTx(tx, task, reason.slice(0, 120));
    const slot = await reserveForTaskTx(tx, task, unit.itemId, { excludeLocationIds: previous ? [previous] : [] });
    return { unitId: unit.id, proposedLocationCode: slot?.code ?? null, proposedLocationShortCode: slot?.shortCode ?? null, noSlot: !slot };
  });
}

/** Cancel the putaway of a pair (it stays at its last confirmed position, no place reserved). */
export async function cancelPutawayTask(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; reason: string },
  ctx: ActorContext
): Promise<OperationResult<{ unitId: string; cancelledTaskId: string | null }>> {
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) throw invalid("Motif requis pour annuler un rangement.");
  return runOperation(db, { opKey: input.opKey, kind: "PUTAWAY_CANCEL", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    return { unitId: unit.id, cancelledTaskId: await releaseActiveTaskTx(tx, unit.id, reason.slice(0, 200)) };
  });
}

type FullLevelRow = { id: string; siteId: string; code: string; shortCode: string; kind: string; status: string; manuallyFull: boolean; capacity: number | null; occupiedCount: number; reservedCount: number };

async function lockFullLevelTx(tx: WarehouseTx, locationId: string): Promise<FullLevelRow> {
  const rows = await tx.$queryRaw<FullLevelRow[]>(
    Prisma.sql`SELECT "id", "siteId", "code", "shortCode", "kind", "status", "manuallyFull", "capacity", "occupiedCount", "reservedCount" FROM "WarehouseLocation" WHERE "id" = ${locationId} FOR UPDATE`
  );
  const loc = rows[0];
  if (!loc) throw notFound("Emplacement");
  if (loc.kind !== "LEVEL") throw conflict("WRONG_CODE_TYPE", "Seul un niveau de rayonnage peut être marqué plein.");
  if (loc.status === "RETIRED") throw conflict("LOCATION_NOT_USABLE", `${loc.code} est retiré.`);
  return loc;
}

/**
 * W-49 — mark a level full by hand (nothing more fits on the shelf). It is never proposed again,
 * the places reserved on it are given back (their tasks go back to PENDING and are re-proposed).
 * Pairs already there stay and become its capacity, now confirmed by a person. The mark clears itself
 * when a pair leaves the level (moveOccupancyTx), which then has exactly one free place.
 * « Libérer » by hand says there is room again: the size is no longer confirmed, a shoe level takes the
 * size of the biggest level of its row (levelRoom.ts), any other at least one place. Different from BLOCKED.
 */
async function setLevelFullTx(tx: WarehouseTx, loc: FullLevelRow, full: boolean, reason: string | null): Promise<number> {
  if (!full) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "manuallyFull" = false, "fullSetAt" = NULL, "fullReason" = NULL, "capacityConfirmed" = false,
        "capacity" = CASE WHEN "capacity" IS NULL THEN NULL ELSE GREATEST("capacity", "occupiedCount" + "reservedCount" + 1) END, "updatedAt" = now()
      WHERE "id" = ${loc.id}`);
    return 0;
  }
  const released = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    UPDATE "WarehousePutawayTask"
    SET "status" = 'PENDING', "proposedLocationId" = NULL, "reservedAt" = NULL, "reservationExpiresAt" = NULL,
        "holdReason" = 'LEVEL_FULL', "updatedAt" = now()
    WHERE "proposedLocationId" = ${loc.id} AND "status" = 'RESERVED' RETURNING "id"`);
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehouseLocation"
    SET "manuallyFull" = true, "fullSetAt" = CASE WHEN "manuallyFull" THEN "fullSetAt" ELSE now() END,
        "fullReason" = ${reason}, "reservedCount" = 0, "capacityConfirmed" = true,
        -- What it holds now is its real size, said by a person: the next pair that leaves opens exactly one place.
        "capacity" = "occupiedCount", "updatedAt" = now()
    WHERE "id" = ${loc.id}`);
  return released.length;
}

/**
 * « Il reste N places ici », said by the person standing at the shelf (2026-12-30).
 *
 * The app never sees a shelf: it knows what was counted on a level, and a count is not a size. This is the one gesture
 * that gives the real size: what the level holds now plus the places the person sees. 0 is « Plein ». From then on the
 * level is exact (each pair out opens one place, each pair in fills one) and is never estimated again.
 */
export async function setLevelRoom(
  db: WarehouseDb,
  input: { opKey: string; locationId: string; free: number },
  ctx: ActorContext
): Promise<OperationResult<{ locationCode: string; occupiedCount: number; capacity: number; free: number; releasedReservations: number }>> {
  const free = Number(input.free);
  if (!Number.isInteger(free) || free < 0 || free > 500) throw invalid("Places libres : un nombre entier, 0 pour « plein ».");
  return runOperation(db, { opKey: input.opKey, kind: "LEVEL_SET_ROOM", request: { ...input, free }, ctx }, async (tx) => {
    const loc = await lockFullLevelTx(tx, input.locationId);
    if (free === 0) {
      const released = await setLevelFullTx(tx, loc, true, "Plus de place (dit au rayon)");
      return { locationCode: loc.shortCode, occupiedCount: loc.occupiedCount, capacity: loc.occupiedCount, free: 0, releasedReservations: released };
    }
    // Pairs already promised this level keep their place: the places seen free are those nobody holds yet.
    const capacity = loc.occupiedCount + loc.reservedCount + free;
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation"
      SET "manuallyFull" = false, "fullSetAt" = NULL, "fullReason" = NULL, "capacity" = ${capacity}, "capacityConfirmed" = true, "updatedAt" = now()
      WHERE "id" = ${loc.id}`);
    return { locationCode: loc.shortCode, occupiedCount: loc.occupiedCount, capacity, free, releasedReservations: 0 };
  });
}

/** "Marquer plein" / "Libérer" from the locations list (one or several levels) or the level detail. */
export async function setLevelFull(
  db: WarehouseDb,
  input: { opKey: string; locationIds: string[]; full: boolean; reason?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ locationCodes: string[]; manuallyFull: boolean; releasedReservations: number }>> {
  const ids = [...new Set((input.locationIds ?? []).map(String))].sort();
  if (ids.length === 0) throw invalid("Aucun niveau choisi.");
  if (ids.length > 500) throw invalid("500 niveaux au plus par action.");
  return runOperation(db, { opKey: input.opKey, kind: "LEVEL_SET_FULL", request: { ...input, locationIds: ids }, ctx }, async (tx) => {
    const reason = String(input.reason ?? "").trim().slice(0, 200) || null;
    const codes: string[] = [];
    let releasedReservations = 0;
    for (const id of ids) {
      const loc = await lockFullLevelTx(tx, id);
      releasedReservations += await setLevelFullTx(tx, loc, Boolean(input.full), reason);
      codes.push(loc.shortCode);
    }
    return { locationCodes: codes, manuallyFull: Boolean(input.full), releasedReservations };
  });
}

/**
 * "Pas de place ici" at the shelf: the proposed level (or the one named) does not take the pair.
 * It is marked full (W-49) and the next usable level is proposed, in ONE operation (one opKey:
 * a replay returns the same answer, never marks or proposes twice). The pair does not move.
 */
export async function noRoomHere(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; locationId?: string | null; reason?: string | null },
  ctx: ActorContext
): Promise<
  OperationResult<{ unitId: string; fullLocationCode: string | null; proposedLocationId: string | null; proposedLocationCode: string | null; proposedLocationShortCode: string | null; noSlot: boolean }>
> {
  return runOperation(db, { opKey: input.opKey, kind: "PUTAWAY_NO_ROOM", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    const task = await getActiveTaskTx(tx, unit.id);
    if (!task) throw conflict("UNIT_STATE_CONFLICT", "Aucune tâche de rangement active pour cette paire.");
    const levelId = input.locationId || task.proposedLocationId;
    if (!levelId) throw conflict("UNIT_STATE_CONFLICT", "Aucune place proposée pour cette paire : rien à marquer plein.");
    const loc = await lockFullLevelTx(tx, levelId);
    await setLevelFullTx(tx, loc, true, String(input.reason ?? "").trim().slice(0, 200) || "Pas de place (rangement)");
    let fresh = (await getActiveTaskTx(tx, unit.id)) as TaskRow;
    // The pair held a place on ANOTHER level (the scanned one was not the proposal): give it back first.
    if (fresh.status === "RESERVED") {
      await unreserveTaskTx(tx, fresh, "NO_ROOM");
      fresh = (await getActiveTaskTx(tx, unit.id)) as TaskRow;
    }
    const slot = await reserveForTaskTx(tx, fresh, unit.itemId, { excludeLocationIds: [loc.id] });
    return {
      unitId: unit.id,
      fullLocationCode: loc.shortCode,
      proposedLocationId: slot?.id ?? null,
      proposedLocationCode: slot?.code ?? null,
      proposedLocationShortCode: slot?.shortCode ?? null,
      noSlot: !slot,
    };
  });
}

/**
 * "Emplacement plein" raised at the shelf (A36): the level is marked full by hand (W-49, not blocked:
 * it frees itself when a pair leaves), the places reserved on it are released (their tasks go back
 * to PENDING and get re-proposed), and a discrepancy is opened so capacity is reviewed.
 * Pairs already there are not touched.
 */
export async function reportLevelFull(
  db: WarehouseDb,
  input: { opKey: string; locationId: string; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ locationCode: string; releasedReservations: number; exceptionId: string }>> {
  return runOperation(db, { opKey: input.opKey, kind: "LEVEL_FULL", request: input, ctx }, async (tx) => {
    const loc = await lockFullLevelTx(tx, input.locationId);
    const releasedReservations = await setLevelFullTx(tx, loc, true, String(input.note ?? "").trim().slice(0, 200) || "Signalé plein sur place");
    const exceptionId = await openExceptionTx(
      tx,
      {
        siteId: loc.siteId,
        type: "LEVEL_FULL",
        locationId: loc.id,
        details: { capacity: loc.capacity, occupiedCount: loc.occupiedCount, reservedCount: loc.reservedCount, note: input.note ?? null, releasedTasks: releasedReservations },
        opKey: `${input.opKey}:exc`,
      },
      ctx
    );
    return { locationCode: loc.code, releasedReservations, exceptionId };
  });
}
