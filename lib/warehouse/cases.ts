import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { unitShortRef } from "./codes";
import type { WarehouseConn, WarehouseDb, WarehouseTx } from "./db";
import { conflict, invalid, notFound } from "./errors";
import { openExceptionTx } from "./exceptions";
import { listItemGtins } from "./items";
import { runOperation, type OperationResult } from "./operations";
import { buildCaseLabelPayload, enqueuePrintJobTx, type PrintOutcome } from "./printing";
import { BOXES_FAMILY } from "./productFamily";
import {
  isStorageKind,
  type ActorContext,
  type BoxCondition,
  type LocationKind,
  type OwnerKind,
  type UnitCondition,
  type UnitOrigin,
  type UnitOutReason,
  type UnitQcState,
  type UnitSaleState,
} from "./types";
import {
  applyUnitChangeTx,
  countCaseInBoxTx,
  createCaseTx,
  createUnitTx,
  ensureCaseTaskTx,
  insertCaseEventTx,
  lockCasePiecesTx,
  lockCaseTx,
  lockUnitTx,
  MAX_CASE_QTY,
  moveCaseTx,
  moveOccupancyTx,
  placeCaseTx,
  releaseTaskKeepBoxTx,
  type CaseRow,
  type CaseStatus,
} from "./units";

/**
 * Boxes of identical pieces (« Boîtes »): a permanent plastic box on a shelf, always the same article inside, ONE label.
 * Scanning it says how many pieces it holds; the database knows it too (the pieces in it). It is created, refilled,
 * emptied, counted and moved here; it takes one place on its level whatever it holds (units.ts, « Boxes »).
 *
 * The pieces stay WarehouseUnits (one per piece, no label of their own): an order reserves, picks and ships one piece
 * like a pair. Everything done to the box itself is written in its own journal (WarehouseCaseEvent).
 */

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

// ───────────────────────────── Read ─────────────────────────────

export type CaseListRow = {
  id: string;
  code: string;
  status: CaseStatus;
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  itemGtin: string | null;
  itemStyleCode: string | null;
  locationId: string | null;
  locationCode: string | null;
  locationShortCode: string | null;
  locationKind: LocationKind | null;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  ownerName: string | null;
  /** Pieces in the box now. */
  inBox: number;
  /** Among them, reserved for an order (picked from the box when the order is prepared). */
  reserved: number;
  /** In the box and free: what can still be taken out or sold. */
  free: number;
  /** Pieces of the box in stock but not in it (cart, packing table, put elsewhere). */
  elsewhere: number;
  initialQty: number;
  createdAt: string;
  updatedAt: string;
  retiredAt: string | null;
  lastEventAt: string | null;
};

export type CaseHistoryEntry = {
  at: string;
  /** CASE: a gesture on the box itself; PIECES: pieces of the box moved by another gesture (sale, missing…). */
  source: "CASE" | "PIECES";
  type: string;
  /** Pieces added (+) or taken out (−) by a box gesture; null for piece movements. */
  delta: number | null;
  pieces: number;
  quantityAfter: number | null;
  reason: string | null;
  note: string | null;
  fromShortCode: string | null;
  toShortCode: string | null;
  operatorName: string | null;
  actorRole: string | null;
  details: Record<string, unknown> | null;
};

export type CaseDetail = CaseListRow & {
  /** Barcodes of the article: scanning one counts one piece (« tout scanner »). */
  gtins: string[];
  missing: number;
  out: number;
  piecesElsewhere: { unitId: string; shortRef: string; locationCode: string | null; locationShortCode: string | null; locationKind: string | null; allocated: boolean }[];
  /** The box waits at the reception desk or on a cart: the task that puts it away. */
  putaway: { taskId: string; status: string; proposedShortCode: string | null } | null;
  history: CaseHistoryEntry[];
};

type CaseListDb = Omit<CaseListRow, "createdAt" | "updatedAt" | "retiredAt" | "lastEventAt"> & {
  createdAt: Date;
  updatedAt: Date;
  retiredAt: Date | null;
  lastEventAt: Date | null;
};

const CASE_SELECT = Prisma.sql`
  SELECT c."id", c."code", c."status", c."itemId", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
         i."imageUrl" AS "itemImageUrl", i."gtin" AS "itemGtin", i."styleCode" AS "itemStyleCode",
         c."locationId", l."code" AS "locationCode", l."shortCode" AS "locationShortCode", l."kind" AS "locationKind",
         c."ownerKind", c."ownerPartnerId", p."name" AS "ownerName",
         coalesce(q."inBox", 0)::int AS "inBox", coalesce(q."reserved", 0)::int AS "reserved",
         (coalesce(q."inBox", 0) - coalesce(q."reserved", 0))::int AS "free", coalesce(q."elsewhere", 0)::int AS "elsewhere",
         c."initialQty", c."createdAt", c."updatedAt", c."retiredAt",
         (SELECT max(e."createdAt") FROM "WarehouseCaseEvent" e WHERE e."caseId" = c."id") AS "lastEventAt"
  FROM "WarehouseCase" c
  JOIN "WarehouseItem" i ON i."id" = c."itemId"
  LEFT JOIN "WarehouseLocation" l ON l."id" = c."locationId"
  LEFT JOIN "Partner" p ON p."id" = c."ownerPartnerId"
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE u."currentLocationId" = c."locationId") AS "inBox",
           count(*) FILTER (WHERE u."currentLocationId" = c."locationId" AND EXISTS (
             SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE')) AS "reserved",
           count(*) FILTER (WHERE u."currentLocationId" IS DISTINCT FROM c."locationId") AS "elsewhere"
    FROM "WarehouseUnit" u WHERE u."caseId" = c."id" AND u."presence" = 'PRESENT'
  ) q ON true`;

function toListRow(r: CaseListDb): CaseListRow {
  return { ...r, createdAt: iso(r.createdAt) as string, updatedAt: iso(r.updatedAt) as string, retiredAt: iso(r.retiredAt), lastEventAt: iso(r.lastEventAt) };
}

/** The boxes of a site, in walking order of their places. `search`: code, article, brand, barcode or place. */
export async function listCases(
  conn: WarehouseConn,
  input: { siteId?: string | null; search?: string | null; status?: "ACTIVE" | "RETIRED" | "ALL" | null; limit?: number | null }
): Promise<{ rows: CaseListRow[]; totals: { boxes: number; pieces: number; empty: number } }> {
  const where: Prisma.Sql[] = [];
  if (input.siteId) where.push(Prisma.sql`c."siteId" = ${input.siteId}`);
  const status = input.status ?? "ACTIVE";
  if (status !== "ALL") where.push(Prisma.sql`c."status" = ${status}`);
  const search = String(input.search ?? "").trim();
  if (search) {
    const like = `%${search.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    where.push(Prisma.sql`(c."code" ILIKE ${like} OR i."name" ILIKE ${like} OR i."brand" ILIKE ${like} OR i."styleCode" ILIKE ${like}
      OR l."code" ILIKE ${like} OR l."shortCode" ILIKE ${like}
      OR EXISTS (SELECT 1 FROM "WarehouseItemAlias" a WHERE a."itemId" = c."itemId" AND a."namespace" = 'GTIN' AND a."value" = ${search.replace(/\s+/g, "")}))`);
  }
  const limit = Math.min(Math.max(Number(input.limit) || 300, 1), 1000);
  const rows = await conn.$queryRaw<CaseListDb[]>(Prisma.sql`
    ${CASE_SELECT}
    ${where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty}
    ORDER BY c."status", l."walkSequence" NULLS LAST, l."code" NULLS LAST, c."createdAt" DESC
    LIMIT ${limit}`);
  const list = rows.map(toListRow);
  return {
    rows: list,
    totals: { boxes: list.length, pieces: list.reduce((s, r) => s + r.inBox, 0), empty: list.filter((r) => r.status === "ACTIVE" && r.inBox === 0).length },
  };
}

/** Everything about one box: content, owner, place, pieces out of it, putaway, and its story. Read only. */
export async function getCaseDetail(conn: WarehouseConn, codeOrId: string): Promise<CaseDetail> {
  const key = String(codeOrId ?? "").trim();
  const rows = await conn.$queryRaw<CaseListDb[]>(Prisma.sql`${CASE_SELECT} WHERE c."code" = ${key.toUpperCase()} OR c."id" = ${key.toLowerCase()}`);
  if (!rows[0]) throw notFound("Boîte");
  const box = toListRow(rows[0]);
  const [gtins, counts, elsewhere, task, events, moves] = await Promise.all([
    listItemGtins(conn, box.itemId),
    conn.$queryRaw<{ missing: number; out: number }[]>(Prisma.sql`
      SELECT count(*) FILTER (WHERE "presence" = 'MISSING')::int AS "missing", count(*) FILTER (WHERE "presence" = 'OUT')::int AS "out"
      FROM "WarehouseUnit" WHERE "caseId" = ${box.id}`),
    conn.$queryRaw<{ unitId: string; locationCode: string | null; locationShortCode: string | null; locationKind: string | null; allocated: boolean }[]>(Prisma.sql`
      SELECT u."id" AS "unitId", l."code" AS "locationCode", l."shortCode" AS "locationShortCode", l."kind" AS "locationKind",
             EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE') AS "allocated"
      FROM "WarehouseUnit" u LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
      WHERE u."caseId" = ${box.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" IS DISTINCT FROM ${box.locationId}
      ORDER BY u."receivedAt", u."id" LIMIT 200`),
    conn.$queryRaw<{ taskId: string; status: string; proposedShortCode: string | null }[]>(Prisma.sql`
      SELECT t."id" AS "taskId", t."status", pl."shortCode" AS "proposedShortCode"
      FROM "WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId"
      LEFT JOIN "WarehouseLocation" pl ON pl."id" = t."proposedLocationId"
      WHERE u."caseId" = ${box.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" = ${box.locationId ?? ""}
        AND t."status" IN ('PENDING', 'RESERVED')
      LIMIT 1`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT e."createdAt", e."type", e."delta", e."quantityAfter", e."reason", e."note", e."details", e."actorRole",
             fl."shortCode" AS "fromShortCode", tl."shortCode" AS "toShortCode", o."name" AS "operatorName"
      FROM "WarehouseCaseEvent" e
      LEFT JOIN "WarehouseLocation" fl ON fl."id" = e."fromLocationId"
      LEFT JOIN "WarehouseLocation" tl ON tl."id" = e."toLocationId"
      LEFT JOIN "WarehouseOperator" o ON o."id" = e."operatorId"
      WHERE e."caseId" = ${box.id}
      ORDER BY e."createdAt" DESC LIMIT 100`),
    // What other gestures did to its pieces (an order shipped one, one went missing…), one line per gesture. The
    // gestures already told by the box's own journal (same action key) are not repeated.
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT min(m."createdAt") AS "createdAt", m."type", count(*)::int AS "pieces", max(m."reason") AS "reason", max(m."note") AS "note",
             max(m."actorRole") AS "actorRole", max(o."name") AS "operatorName",
             max(fl."shortCode") AS "fromShortCode", max(tl."shortCode") AS "toShortCode", (array_agg(m."changes"))[1] AS "details"
      FROM "WarehouseMovement" m
      JOIN "WarehouseUnit" u ON u."id" = m."unitId"
      LEFT JOIN "WarehouseOperator" o ON o."id" = m."operatorId"
      LEFT JOIN "WarehouseLocation" fl ON fl."id" = m."fromLocationId"
      LEFT JOIN "WarehouseLocation" tl ON tl."id" = m."toLocationId"
      WHERE u."caseId" = ${box.id}
        AND m."type" NOT IN ('LABEL_PRINT', 'LABEL_REPRINT', 'LABEL_VERIFIED')
        AND NOT EXISTS (SELECT 1 FROM "WarehouseCaseEvent" e WHERE e."caseId" = ${box.id} AND e."opKey" = m."opKey")
      GROUP BY coalesce(m."opKey", m."id"), m."type"
      ORDER BY min(m."createdAt") DESC LIMIT 100`),
  ]);
  const history: CaseHistoryEntry[] = [
    ...events.map((e) => ({
      at: iso(e.createdAt) as string,
      source: "CASE" as const,
      type: e.type,
      delta: e.delta,
      pieces: Math.abs(e.delta),
      quantityAfter: e.quantityAfter,
      reason: e.reason,
      note: e.note,
      fromShortCode: e.fromShortCode,
      toShortCode: e.toShortCode,
      operatorName: e.operatorName,
      actorRole: e.actorRole,
      details: e.details ?? null,
    })),
    ...moves.map((m) => ({
      at: iso(m.createdAt) as string,
      source: "PIECES" as const,
      type: m.type,
      delta: null,
      pieces: m.pieces,
      quantityAfter: null,
      reason: m.reason,
      note: m.note,
      fromShortCode: m.fromShortCode,
      toShortCode: m.toShortCode,
      operatorName: m.operatorName,
      actorRole: m.actorRole,
      details: m.details ?? null,
    })),
  ]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, 150);
  return {
    ...box,
    gtins: gtins.map((g) => g.gtin),
    missing: counts[0]?.missing ?? 0,
    out: counts[0]?.out ?? 0,
    piecesElsewhere: elsewhere.map((p) => ({ ...p, shortRef: unitShortRef(p.unitId) })),
    putaway: task[0] ?? null,
    history,
  };
}

// ───────────────────────────── Shared pieces of the gestures ─────────────────────────────

type PlaceRow = { id: string; siteId: string; code: string; shortCode: string; kind: LocationKind; holdsUnits: boolean; status: string; productFamily: string };

async function placeForBoxTx(tx: WarehouseTx, locationId: string, siteId: string, _itemId: string, opts: { force?: boolean } = {}): Promise<PlaceRow> {
  const rows = await tx.$queryRaw<PlaceRow[]>(Prisma.sql`
    SELECT "id", "siteId", "code", "shortCode", "kind", "holdsUnits", "status", "productFamily" FROM "WarehouseLocation" WHERE "id" = ${locationId}`);
  const loc = rows[0];
  if (!loc) throw notFound("Emplacement");
  if (loc.siteId !== siteId) throw conflict("SITE_MISMATCH", `${loc.code} appartient à un autre site.`);
  if (!loc.holdsUnits) throw conflict("LOCATION_NOT_USABLE", `${loc.code} est un repère de structure, pas une place.`);
  if (loc.status === "RETIRED") throw conflict("LOCATION_NOT_USABLE", `${loc.code} est retiré.`);
  if (!(isStorageKind(loc.kind) || loc.kind === "RECEIVING" || loc.kind === "CART")) {
    throw conflict("WRONG_CODE_TYPE", `${loc.code} : une boîte se pose sur un niveau, en zone de stockage, en réception ou sur un chariot.`);
  }
  // A rack level takes a box only when it is a « Boîtes » level (pairs and boxes never share a level). The reception
  // desk, carts and storage zones take any box; `force` records reality (stock-take).
  if (loc.kind === "LEVEL" && !opts.force && loc.productFamily !== BOXES_FAMILY) {
    throw conflict("FAMILY_MISMATCH", `${loc.shortCode} n'est pas un niveau de boîtes : une boîte se pose sur un niveau « Boîtes » (Emplacements › Type de rack).`, {
      locationFamily: loc.productFamily,
      itemFamily: BOXES_FAMILY,
    });
  }
  return loc;
}

/** The article of the box today (a merged variant answers with the one it was merged into). */
async function caseItemIdTx(tx: WarehouseConn, box: Pick<CaseRow, "itemId">): Promise<string> {
  const item = await tx.$queryRaw<{ status: string; mergedIntoId: string | null }[]>(Prisma.sql`
    SELECT "status", "mergedIntoId" FROM "WarehouseItem" WHERE "id" = ${box.itemId}`);
  return item[0]?.status === "MERGED" && item[0].mergedIntoId ? item[0].mergedIntoId : box.itemId;
}

function requireActivePlacedCase(box: CaseRow): string {
  if (box.status !== "ACTIVE") throw conflict("UNIT_STATE_CONFLICT", `${box.code} est retirée du service.`);
  if (!box.locationId) throw conflict("UNIT_STATE_CONFLICT", `${box.code} n'a pas de place : la déplacer d'abord sur son emplacement (« Déplacer »).`);
  return box.locationId;
}

const ORIGIN_OF: Record<OwnerKind, UnitOrigin> = { OWN: "OWN_STOCK", PARTNER: "CONSIGNMENT", UNKNOWN: "STOCK_TAKE" };

/**
 * `n` new pieces straight into the box, on its place: the box's owner and article, the state of the pieces already in
 * it (a box in quarantine stays in quarantine), and the price its pieces carry (same owner, same article).
 */
async function putNewPiecesTx(
  tx: WarehouseTx,
  box: CaseRow,
  n: number,
  opts: { condition?: UnitCondition | null; note: string },
  ctx: ActorContext,
  opKey: string
): Promise<string[]> {
  const locationId = requireActivePlacedCase(box);
  const itemId = await caseItemIdTx(tx, box);
  const ref = (
    await tx.$queryRaw<{ condition: UnitCondition; boxCondition: BoxCondition; qcState: UnitQcState; saleState: UnitSaleState }[]>(Prisma.sql`
      SELECT "condition", "boxCondition", "qcState", "saleState" FROM "WarehouseUnit"
      WHERE "caseId" = ${box.id} AND "presence" = 'PRESENT' AND "currentLocationId" = ${locationId}
      ORDER BY "receivedAt" DESC, "id" DESC LIMIT 1`)
  )[0];
  const unknownOwner = box.ownerKind === "UNKNOWN";
  const quarantined = ref?.qcState === "QUARANTINE";
  const qcState: UnitQcState = quarantined ? "QUARANTINE" : unknownOwner ? "PENDING" : "PASSED";
  const saleState: UnitSaleState = quarantined || unknownOwner ? "BLOCKED" : ref && ref.saleState !== "BLOCKED" ? ref.saleState : "STORAGE_ONLY";
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const { unit } = await createUnitTx(
      tx,
      {
        siteId: box.siteId,
        siteCode: box.siteCode,
        itemId,
        ownerKind: box.ownerKind,
        ownerPartnerId: box.ownerPartnerId,
        agreementId: box.agreementId,
        originType: ORIGIN_OF[box.ownerKind],
        originBatchId: null,
        locationId,
        condition: opts.condition ?? ref?.condition ?? "NEW",
        boxCondition: ref?.boxCondition ?? "GOOD",
        qcState,
        saleState,
        movementType: "RECEIVE",
        note: opts.note,
        caseId: box.id,
      },
      ctx,
      opKey
    );
    ids.push(unit.id);
  }
  // Same box, same price: the validated price of its pieces (same owner, same article) carries over to the new ones.
  const price = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT p."id" FROM "WarehouseUnitPrice" p JOIN "WarehouseUnit" u ON u."id" = p."unitId"
    WHERE u."caseId" = ${box.id} AND p."status" = 'VALIDATED' AND p."itemId" = ${itemId}
      AND u."ownerKind" = ${box.ownerKind} AND u."ownerPartnerId" IS NOT DISTINCT FROM ${box.ownerPartnerId}
    ORDER BY p."validatedAt" DESC NULLS LAST, p."createdAt" DESC LIMIT 1`);
  if (price[0] && ids.length) {
    for (const unitId of ids) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseUnitPrice"
          ("id", "unitId", "itemId", "agreementId", "currency", "publicPrice", "sellerNet", "fees", "margin", "source", "basisAmount",
           "basisCurrency", "basisRef", "basisIncludesFees", "basisObservedAt", "factor", "status", "note", "setByRole", "setByOperatorId", "validatedAt")
        SELECT ${randomUUID()}, ${unitId}, p."itemId", p."agreementId", p."currency", p."publicPrice", p."sellerNet", p."fees", p."margin", p."source",
               p."basisAmount", p."basisCurrency", p."basisRef", p."basisIncludesFees", p."basisObservedAt", p."factor", 'VALIDATED',
               ${`Prix de la boîte ${box.code}`}, p."setByRole", p."setByOperatorId", now()
        FROM "WarehouseUnitPrice" p WHERE p."id" = ${price[0].id}`);
    }
  }
  return ids;
}

/** Free pieces in the box (in it, not reserved for an order), locked; `newestFirst` for a count, oldest first otherwise. */
async function lockFreePiecesTx(tx: WarehouseTx, box: CaseRow, n: number, newestFirst = false) {
  const locationId = requireActivePlacedCase(box);
  const ids = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT u."id" FROM "WarehouseUnit" u
    WHERE u."caseId" = ${box.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" = ${locationId}
      AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE')
    ORDER BY ${newestFirst ? Prisma.sql`u."receivedAt" DESC, u."id" DESC` : Prisma.sql`u."receivedAt", u."id"`}
    LIMIT ${n}`);
  const out = [];
  for (const r of ids) out.push(await lockUnitTx(tx, r.id));
  return out;
}

async function reservedInBoxTx(tx: WarehouseConn, box: CaseRow): Promise<number> {
  if (!box.locationId) return 0;
  const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehouseUnit" u
    WHERE u."caseId" = ${box.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" = ${box.locationId}
      AND EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE')`);
  return rows[0]?.n ?? 0;
}

async function enqueueCaseLabelTx(
  tx: WarehouseTx,
  box: CaseRow,
  ctx: ActorContext,
  opKey: string,
  reprint: { reason: string } | null = null
): Promise<PrintOutcome> {
  const { siteId, ...payload } = await buildCaseLabelPayload(tx, box.id, Boolean(reprint));
  const previous = reprint
    ? (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "WarehousePrintJob" WHERE "objectType" = 'CASE' AND "objectId" = ${box.id} ORDER BY "createdAt" DESC LIMIT 1`))[0]?.id ?? null
    : null;
  return enqueuePrintJobTx(
    tx,
    {
      siteId,
      stationId: ctx.stationId,
      labelKind: "PAIR",
      objectType: "CASE",
      objectId: box.id,
      labelCode: box.code,
      payload,
      opKey: `${opKey}:print`,
      isReprint: Boolean(reprint),
      reprintOfJobId: previous,
      reason: reprint?.reason ?? null,
    },
    ctx
  );
}

function requireReason(reason: string | null | undefined, what: string): string {
  const r = String(reason ?? "").trim();
  if (r.length < 3) throw invalid(`Motif requis pour ${what}.`);
  return r.slice(0, 500);
}

function quantityOf(value: unknown, min: number, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > MAX_CASE_QTY) throw invalid(`${what} : de ${min} à ${MAX_CASE_QTY} pièces.`);
  return n;
}

type CaseAnswer = { case: { id: string; code: string; inBox: number; locationShortCode: string | null } };

async function answer(tx: WarehouseConn, box: CaseRow): Promise<CaseAnswer["case"]> {
  const loc = box.locationId
    ? (await tx.$queryRaw<{ shortCode: string }[]>(Prisma.sql`SELECT "shortCode" FROM "WarehouseLocation" WHERE "id" = ${box.locationId}`))[0]?.shortCode ?? null
    : null;
  return { id: box.id, code: box.code, inBox: await countCaseInBoxTx(tx, box.id), locationShortCode: loc };
}

// ───────────────────────────── Gestures ─────────────────────────────

export type CreateCaseInput = {
  opKey: string;
  siteId: string;
  itemId: string;
  /** Where the box is set down: a level, a storage zone, the reception desk or a cart (then it is put away as one). */
  locationId: string;
  /** Pieces put in it now: typed, or counted by scanning each one. 0 = set up empty, filled later. */
  quantity: number;
  ownerKind?: OwnerKind | null;
  ownerPartnerId?: string | null;
  condition?: UnitCondition | null;
  note?: string | null;
  /** Print its label on the desk's printer (default true). */
  print?: boolean;
  /** The level is marked full by hand and the operator confirmed it takes the box anyway. */
  acceptManualFull?: boolean;
};

export type CreateCaseResult = CaseAnswer & { print: PrintOutcome; overCapacity: boolean; taskId: string | null };

/**
 * A new box: one code, its place taken, its pieces created in it (one WarehouseUnit each, no label of their own),
 * its label printed once for good. Owner OWN unless told otherwise.
 */
export async function createCase(db: WarehouseDb, input: CreateCaseInput, ctx: ActorContext): Promise<OperationResult<CreateCaseResult>> {
  const quantity = quantityOf(input.quantity, 0, "Pièces dans la boîte");
  const ownerKind: OwnerKind = input.ownerKind ?? "OWN";
  if (!["OWN", "PARTNER", "UNKNOWN"].includes(ownerKind)) throw invalid("Propriétaire invalide.");
  const ownerPartnerId = ownerKind === "PARTNER" ? String(input.ownerPartnerId ?? "").trim() || null : null;
  if (ownerKind === "PARTNER" && !ownerPartnerId) throw invalid("Déposant requis pour une boîte de partenaire.");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_CREATE", request: input, ctx, timeoutMs: quantity > 20 ? 120_000 : undefined }, async (tx) => {
    const site = (await tx.$queryRaw<{ code: string }[]>(Prisma.sql`SELECT "code" FROM "WarehouseSite" WHERE "id" = ${input.siteId}`))[0];
    if (!site) throw notFound("Site");
    const item = (await tx.$queryRaw<{ id: string; status: string; mergedIntoId: string | null }[]>(Prisma.sql`
      SELECT "id", "status", "mergedIntoId" FROM "WarehouseItem" WHERE "id" = ${input.itemId}`))[0];
    if (!item) throw notFound("Article");
    const itemId = item.status === "MERGED" && item.mergedIntoId ? item.mergedIntoId : item.id;
    const loc = await placeForBoxTx(tx, input.locationId, input.siteId, itemId);
    let agreementId: string | null = null;
    if (ownerPartnerId) {
      const partner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${ownerPartnerId}`);
      if (!partner[0]) throw notFound("Partenaire");
      agreementId =
        (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT "id" FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${ownerPartnerId} AND "status" = 'ACTIVE' ORDER BY "version" DESC LIMIT 1`))[0]?.id ?? null;
    }
    const created = await createCaseTx(tx, {
      siteId: input.siteId,
      siteCode: site.code,
      itemId,
      originBatchId: null,
      quantity,
      locationId: loc.id,
      ownerKind,
      ownerPartnerId,
      agreementId,
      allowEmpty: true,
      acceptManualFull: input.acceptManualFull,
    });
    const box = await lockCaseTx(tx, { id: created.id });
    const note = String(input.note ?? "").trim().slice(0, 500) || null;
    const unitIds = await putNewPiecesTx(tx, box, quantity, { condition: input.condition, note: `Mise en boîte ${box.code}` }, ctx, input.opKey);
    await insertCaseEventTx(
      tx,
      { caseId: box.id, type: "CREATE", delta: quantity, quantityAfter: quantity, toLocationId: loc.id, note, details: { ownerKind, ...(created.overCapacity ? { overCapacity: true } : {}) }, opKey: input.opKey },
      ctx
    );
    const taskId = unitIds.length ? await ensureCaseTaskTx(tx, box, { batchId: null, firstNewUnitId: unitIds[0] }, ctx) : null;
    const print: PrintOutcome =
      input.print === false ? { status: "NOT_QUEUED", reason: "NO_STATION", message: "Impression non demandée." } : await enqueueCaseLabelTx(tx, box, ctx, input.opKey);
    if (print.status === "QUEUED") {
      await insertCaseEventTx(tx, { caseId: box.id, type: "PRINT", quantityAfter: quantity, details: { jobId: print.jobId }, opKey: `${input.opKey}:print` }, ctx);
    }
    return { case: await answer(tx, box), print, overCapacity: created.overCapacity, taskId };
  });
}

/** Restock: `quantity` pieces put in the box, on its shelf. Same label, nothing printed, nothing to put away. */
export async function addToCase(
  db: WarehouseDb,
  input: { opKey: string; code: string; quantity: number; condition?: UnitCondition | null; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<CaseAnswer & { added: number }>> {
  const quantity = quantityOf(input.quantity, 1, "Pièces ajoutées");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_ADD", request: input, ctx, timeoutMs: quantity > 20 ? 120_000 : undefined }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    requireActivePlacedCase(box);
    const note = String(input.note ?? "").trim().slice(0, 500) || null;
    const addedIds = await putNewPiecesTx(tx, box, quantity, { condition: input.condition, note: `Ajout dans la boîte ${box.code}` }, ctx, input.opKey);
    // A box set up at the desk or on a cart and filled afterwards still has to be put away.
    if (addedIds.length) await ensureCaseTaskTx(tx, box, { batchId: null, firstNewUnitId: addedIds[0] }, ctx);
    const total = await countCaseInBoxTx(tx, box.id);
    await insertCaseEventTx(tx, { caseId: box.id, type: "ADD", delta: quantity, quantityAfter: total, toLocationId: box.locationId, note, opKey: input.opKey }, ctx);
    return { case: await answer(tx, box), added: quantity };
  });
}

const OUT_REASONS: UnitOutReason[] = ["SOLD", "WITHDRAWN", "RETURNED_TO_SUPPLIER", "DISPOSED", "OTHER"];

/**
 * « J'en prends une » : `quantity` free pieces leave the stock from the box (oldest first), with the reason of the exit.
 * A piece reserved for an order is never taken here: the order picks it from the box when it is prepared.
 */
export async function removeFromCase(
  db: WarehouseDb,
  input: { opKey: string; code: string; quantity: number; outReason: UnitOutReason; reason: string; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<CaseAnswer & { removed: number; unitIds: string[] }>> {
  const quantity = quantityOf(input.quantity, 1, "Pièces retirées");
  if (!OUT_REASONS.includes(input.outReason)) throw invalid("Motif de sortie invalide.");
  const reason = requireReason(input.reason, "une sortie de la boîte");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_REMOVE", request: input, ctx, timeoutMs: quantity > 20 ? 120_000 : undefined }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    requireActivePlacedCase(box);
    const pieces = await lockFreePiecesTx(tx, box, quantity);
    if (pieces.length < quantity) {
      const reserved = await reservedInBoxTx(tx, box);
      throw conflict(
        "UNIT_STATE_CONFLICT",
        `Seulement ${pieces.length} pièce${pieces.length > 1 ? "s" : ""} libre${pieces.length > 1 ? "s" : ""} dans ${box.code}` +
          (reserved ? ` (${reserved} réservée${reserved > 1 ? "s" : ""} pour des commandes : elles sortent par le prélèvement).` : ".") +
          " Rien n'a été retiré.",
        { free: pieces.length, reserved }
      );
    }
    const note = String(input.note ?? "").trim().slice(0, 500) || null;
    for (const piece of pieces) {
      await releaseTaskKeepBoxTx(tx, piece, "OUT", ctx);
      await moveOccupancyTx(tx, { fromId: piece.currentLocationId, toId: null, unitId: piece.id });
      await applyUnitChangeTx(
        tx,
        piece,
        { presence: "OUT", currentLocationId: null, currentSiteId: piece.currentSiteId, outReason: input.outReason, outAt: new Date(), saleState: "BLOCKED" },
        { type: "OUT", reason, note, changes: { outReason: input.outReason, fromBox: box.code } },
        ctx,
        input.opKey
      );
    }
    const total = await countCaseInBoxTx(tx, box.id);
    await insertCaseEventTx(
      tx,
      { caseId: box.id, type: "REMOVE", delta: -quantity, quantityAfter: total, fromLocationId: box.locationId, reason, note, details: { outReason: input.outReason }, opKey: input.opKey },
      ctx
    );
    return { case: await answer(tx, box), removed: quantity, unitIds: pieces.map((p) => p.id) };
  });
}

/**
 * The box was counted by hand: the database follows the count. More pieces than recorded: pieces declared missing
 * from this box come back first, then new ones are created. Fewer: free pieces are declared missing and one count
 * discrepancy is opened. A count never goes below the pieces reserved for orders.
 */
export async function countCase(
  db: WarehouseDb,
  input: { opKey: string; code: string; counted: number; reason?: string | null; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<CaseAnswer & { before: number; counted: number; found: number; created: number; missing: number; exceptionId: string | null }>> {
  const counted = Number(input.counted);
  if (!Number.isInteger(counted) || counted < 0 || counted > 5000) throw invalid("Nombre compté invalide.");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_COUNT", request: input, ctx, timeoutMs: 120_000 }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    const locationId = requireActivePlacedCase(box);
    const inBox = await lockCasePiecesTx(tx, box);
    const before = inBox.length;
    const reason = String(input.reason ?? "").trim().slice(0, 500) || `Comptage de la boîte : ${counted} au lieu de ${before}`;
    const note = String(input.note ?? "").trim().slice(0, 500) || null;
    let found = 0;
    let created = 0;
    let missing = 0;
    let exceptionId: string | null = null;
    if (counted > before) {
      if (counted - before > MAX_CASE_QTY) throw invalid(`${MAX_CASE_QTY} pièces au plus ajoutées par comptage.`);
      // Pieces declared missing from this box are the first explanation of a surplus: they come back, same identity.
      const lost = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "WarehouseUnit" WHERE "caseId" = ${box.id} AND "presence" = 'MISSING' AND "currentSiteId" = ${box.siteId}
        ORDER BY "updatedAt" DESC, "id" LIMIT ${counted - before}`);
      for (const r of lost) {
        const piece = await lockUnitTx(tx, r.id);
        if (piece.presence !== "MISSING") continue;
        await moveOccupancyTx(tx, { fromId: null, toId: locationId, force: true, unitId: piece.id });
        await applyUnitChangeTx(
          tx,
          piece,
          { presence: "PRESENT", currentLocationId: locationId, currentSiteId: box.siteId },
          { type: "FOUND", reason, note, changes: { withBox: box.code, count: { before, counted } } },
          ctx,
          input.opKey
        );
        await tx.$executeRaw(Prisma.sql`
          UPDATE "WarehouseException"
          SET "status" = 'RESOLVED', "resolution" = 'Retrouvée au comptage de la boîte', "resolutionReason" = ${reason},
              "resolvedAt" = now(), "updatedAt" = now()
          WHERE "unitId" = ${piece.id} AND "type" = 'UNIT_NOT_FOUND' AND "status" = 'OPEN'`);
        found += 1;
      }
      created = counted - before - found;
      if (created > 0) {
        const createdIds = await putNewPiecesTx(tx, box, created, { note: `Comptage de la boîte ${box.code}` }, ctx, input.opKey);
        if (createdIds.length) await ensureCaseTaskTx(tx, box, { batchId: null, firstNewUnitId: createdIds[0] }, ctx);
      }
    } else if (counted < before) {
      const short = before - counted;
      const pieces = await lockFreePiecesTx(tx, box, short, true);
      if (pieces.length < short) {
        const reserved = await reservedInBoxTx(tx, box);
        throw conflict(
          "UNIT_STATE_CONFLICT",
          `${reserved} pièce${reserved > 1 ? "s" : ""} de ${box.code} ${reserved > 1 ? "sont réservées" : "est réservée"} pour des commandes : le compte ne descend pas sous ${reserved}. Traiter ces commandes d'abord.`,
          { reserved }
        );
      }
      for (const piece of pieces) {
        await releaseTaskKeepBoxTx(tx, piece, "MISSING", ctx);
        await moveOccupancyTx(tx, { fromId: piece.currentLocationId, toId: null, unitId: piece.id });
        await applyUnitChangeTx(
          tx,
          piece,
          { presence: "MISSING", currentLocationId: null },
          { type: "MARK_MISSING", reason, note, changes: { fromBox: box.code, count: { before, counted } } },
          ctx,
          input.opKey
        );
        missing += 1;
      }
      exceptionId = await openExceptionTx(
        tx,
        {
          siteId: box.siteId,
          type: "COUNT_MISMATCH",
          locationId,
          rawCode: box.code,
          details: { caseCode: box.code, expected: before, counted, missingUnitIds: pieces.map((p) => p.id), reason },
          opKey: `${input.opKey}:exc`,
        },
        ctx
      );
    }
    const total = await countCaseInBoxTx(tx, box.id);
    await insertCaseEventTx(
      tx,
      {
        caseId: box.id,
        type: "COUNT",
        delta: total - before,
        quantityAfter: total,
        toLocationId: locationId,
        reason: counted === before ? "Compte confirmé" : reason,
        note,
        details: { before, counted, found, created, missing, ...(exceptionId ? { exceptionId } : {}) },
        opKey: input.opKey,
      },
      ctx
    );
    return { case: await answer(tx, box), before, counted, found, created, missing, exceptionId };
  });
}

/** The box changes shelf (or is placed for the first time): one place moves, its pieces follow. */
export async function moveCase(
  db: WarehouseDb,
  input: { opKey: string; code: string; toLocationId: string; reason?: string | null; acceptManualFull?: boolean; force?: boolean },
  ctx: ActorContext
): Promise<OperationResult<CaseAnswer & { result: "MOVED" | "ALREADY_THERE"; overCapacity: boolean; taskId: string | null }>> {
  return runOperation(db, { opKey: input.opKey, kind: "CASE_MOVE", request: input, ctx, timeoutMs: 120_000 }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    if (box.status !== "ACTIVE") throw conflict("UNIT_STATE_CONFLICT", `${box.code} est retirée du service.`);
    if (box.locationId === input.toLocationId) return { case: await answer(tx, box), result: "ALREADY_THERE" as const, overCapacity: false, taskId: null };
    const loc = await placeForBoxTx(tx, input.toLocationId, box.siteId, await caseItemIdTx(tx, box), { force: input.force });
    const reason = String(input.reason ?? "").trim().slice(0, 500) || "Boîte déplacée";
    const { overCapacity } = await moveCaseTx(
      tx,
      box,
      loc,
      { movement: { type: "RELOCATE", reason }, force: Boolean(input.force), acceptManualFull: input.acceptManualFull, taskUnitId: null },
      ctx,
      input.opKey
    );
    // Set down at the reception desk or on a cart, it waits to be put away (as one).
    const taskId = await ensureCaseTaskTx(tx, box, { batchId: null }, ctx);
    return { case: await answer(tx, box), result: "MOVED" as const, overCapacity, taskId };
  });
}

/** Lost or unreadable label: the SAME code printed again. */
export async function reprintCaseLabel(
  db: WarehouseDb,
  input: { opKey: string; code: string; reason: string },
  ctx: ActorContext
): Promise<OperationResult<CaseAnswer & { print: PrintOutcome }>> {
  const reason = requireReason(input.reason, "une réimpression");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_PRINT", request: input, ctx }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    if (box.status !== "ACTIVE") throw conflict("UNIT_STATE_CONFLICT", `${box.code} est retirée du service : pas de nouvelle étiquette.`);
    const print = await enqueueCaseLabelTx(tx, box, ctx, input.opKey, { reason });
    const total = await countCaseInBoxTx(tx, box.id);
    await insertCaseEventTx(
      tx,
      { caseId: box.id, type: "PRINT", quantityAfter: total, reason, details: { status: print.status, ...(print.status === "QUEUED" ? { jobId: print.jobId } : {}) }, opKey: input.opKey },
      ctx
    );
    return { case: await answer(tx, box), print };
  });
}

/** An empty box taken out of service: its place is given back. Its code stays in the registry (a retired box). */
export async function retireCase(db: WarehouseDb, input: { opKey: string; code: string; reason: string }, ctx: ActorContext): Promise<OperationResult<CaseAnswer>> {
  const reason = requireReason(input.reason, "retirer une boîte");
  return runOperation(db, { opKey: input.opKey, kind: "CASE_RETIRE", request: input, ctx }, async (tx) => {
    const box = await lockCaseTx(tx, { code: input.code });
    if (box.status === "RETIRED") return { case: await answer(tx, box) };
    const inBox = await countCaseInBoxTx(tx, box.id);
    if (inBox > 0) {
      throw conflict("UNIT_STATE_CONFLICT", `${box.code} contient encore ${inBox} pièce${inBox > 1 ? "s" : ""} : la vider (retirer ou compter) avant de la retirer.`, { inBox });
    }
    const from = box.locationId;
    await placeCaseTx(tx, box, null);
    await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCase" SET "status" = 'RETIRED', "retiredAt" = now(), "updatedAt" = now() WHERE "id" = ${box.id}`);
    await insertCaseEventTx(tx, { caseId: box.id, type: "RETIRE", quantityAfter: 0, fromLocationId: from, reason, opKey: input.opKey }, ctx);
    return { case: await answer(tx, { ...box, locationId: null }) };
  });
}
