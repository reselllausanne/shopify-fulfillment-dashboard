import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { parseProfile } from "./boxProfiles";
import { resolveProductFamily } from "./productFamily";
import { resolveBoxProfileForUnitTx, suggestBoxProfile } from "./boxRules";
import { UNIT_LABEL_FORMAT_V1, buildCaseCode, buildUnitLabelCode, classifyScan, isUuidV4, stripScannerTransport, swapYZ, toCsv, unitShortRef } from "./codes";
import type { WarehouseConn, WarehouseDb, WarehouseTx } from "./db";
import { DEPOSIT_NO_PRICE } from "./depositSale";
import { WarehouseError, conflict, invalid, notFound } from "./errors";
import { openExceptionTx } from "./exceptions";
import { listItemGtins, resolveGtin, type GtinResolution } from "./items";
import { levelCapacitySql } from "./levelRoom";
import { resolveLocationCode } from "./locations";
import { assertSiteInPilot, assertWritesEnabled, runOperation, type OperationResult } from "./operations";
import type {
  ActorContext,
  BoxCondition,
  LocationKind,
  LocationSummary,
  MovementType,
  OwnerKind,
  UnitCondition,
  UnitOrigin,
  UnitOutReason,
  UnitPresence,
  UnitQcState,
  UnitSaleState,
  UnitSummary,
} from "./types";

/**
 * Physical units. One row = one box, identified forever by its UUID v4.
 *
 * Invariants (also enforced in SQL):
 *  - the id, label code and issuing site never change (trigger);
 *  - current state + its movement are written in the same transaction, version + 1 each time;
 *  - PRESENT ⇔ a confirmed location; nothing here is derived from a channel listing;
 *  - a read (resolveScan, getUnitDetail) never moves or changes anything.
 */

// ───────────────────────────── Read model ─────────────────────────────

const UNIT_SELECT = Prisma.sql`
  SELECT u."id", u."labelCode", u."issuingSiteCode", u."itemId",
         i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode",
         i."sizeLabel" AS "itemSizeLabel", i."gtin" AS "itemGtin", i."imageUrl" AS "itemImageUrl", i."status" AS "itemStatus",
         i."productFamily" AS "itemFamilyOverride", i."sizeEu" AS "itemSizeEu",
         u."ownerKind", u."ownerPartnerId", p."name" AS "ownerName", u."originType", u."originBatchId",
         u."presence", u."currentSiteId", s."code" AS "currentSiteCode", u."currentLocationId",
         l."code" AS "currentLocationCode", l."shortCode" AS "currentLocationShortCode", l."kind" AS "currentLocationKind",
         u."qcState", u."saleState", u."condition", u."boxCondition", u."boxProfile", u."outReason", u."labelPrintCount",
         u."labelVerifiedAt", u."version", u."observedAt", u."receivedAt",
         u."caseId", cs."code" AS "caseCode",
         CASE WHEN u."caseId" IS NULL THEN NULL
              ELSE (SELECT count(*)::int FROM "WarehouseUnit" cu WHERE cu."caseId" = u."caseId" AND cu."presence" = 'PRESENT'
                      AND cu."currentLocationId" = cs."locationId") END AS "caseQty"
  FROM "WarehouseUnit" u
  JOIN "WarehouseItem" i ON i."id" = u."itemId"
  LEFT JOIN "WarehouseCase" cs ON cs."id" = u."caseId"
  LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
  LEFT JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
  LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"`;

type UnitSummaryDb = Omit<UnitSummary, "shortRef" | "productFamily" | "labelVerifiedAt" | "observedAt" | "receivedAt"> & {
  itemFamilyOverride: string | null;
  itemSizeEu: string | null;
  labelVerifiedAt: Date | null;
  observedAt: Date;
  receivedAt: Date;
};

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

function toUnitSummary(row: UnitSummaryDb): UnitSummary {
  const { itemFamilyOverride, itemSizeEu, ...rest } = row;
  return {
    ...rest,
    productFamily: resolveProductFamily({ override: itemFamilyOverride, brand: row.itemBrand, name: row.itemName, sizeLabel: row.itemSizeLabel, sizeEu: itemSizeEu }),
    shortRef: unitShortRef(row.id),
    labelVerifiedAt: iso(row.labelVerifiedAt),
    observedAt: iso(row.observedAt) as string,
    receivedAt: iso(row.receivedAt) as string,
  };
}

export async function getUnitSummary(conn: WarehouseConn, unitId: string): Promise<UnitSummary> {
  const rows = await conn.$queryRaw<UnitSummaryDb[]>(Prisma.sql`${UNIT_SELECT} WHERE u."id" = ${unitId}`);
  if (!rows[0]) throw notFound("Paire", { unitId });
  return toUnitSummary(rows[0]);
}

/** Several pairs in ONE read (a list screen used to read them one by one: one round trip each). Same order as `unitIds`. */
export async function getUnitSummaries(conn: WarehouseConn, unitIds: string[]): Promise<UnitSummary[]> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return [];
  const rows = await conn.$queryRaw<UnitSummaryDb[]>(Prisma.sql`${UNIT_SELECT} WHERE u."id" IN (${Prisma.join(ids)})`);
  const byId = new Map(rows.map((r) => { const u = toUnitSummary(r); return [u.id, u] as const; }));
  return unitIds.map((id) => {
    const u = byId.get(id);
    if (!u) throw notFound("Paire", { unitId: id });
    return u;
  });
}

export type ListUnitsInput = {
  siteId?: string;
  ownerKind?: OwnerKind;
  ownerPartnerId?: string;
  presence?: UnitPresence | UnitPresence[];
  qcState?: UnitQcState;
  saleState?: UnitSaleState;
  itemId?: string;
  locationId?: string;
  batchId?: string;
  /** How the pair entered (RECOVERED, CONSIGNMENT…), one or several. */
  originType?: UnitOrigin | UnitOrigin[];
  /** Pairs received at or after this instant (the reception desk's « today »). */
  receivedSince?: Date;
  /** Free text: label / short ref / GTIN / model / style / size. */
  search?: string;
  limit?: number;
  /** Keyset cursor `<receivedAt ISO>|<id>` of the last row (stable under inserts). */
  cursor?: string | null;
};

function unitFilters(input: ListUnitsInput): Prisma.Sql[] {
  const where: Prisma.Sql[] = [];
  if (input.siteId) where.push(Prisma.sql`u."currentSiteId" = ${input.siteId}`);
  if (input.ownerKind) where.push(Prisma.sql`u."ownerKind" = ${input.ownerKind}`);
  if (input.ownerPartnerId) where.push(Prisma.sql`u."ownerPartnerId" = ${input.ownerPartnerId}`);
  if (input.presence) {
    const list = Array.isArray(input.presence) ? input.presence : [input.presence];
    if (list.length) where.push(Prisma.sql`u."presence" IN (${Prisma.join(list)})`);
  }
  if (input.qcState) where.push(Prisma.sql`u."qcState" = ${input.qcState}`);
  if (input.saleState) where.push(Prisma.sql`u."saleState" = ${input.saleState}`);
  if (input.itemId) where.push(Prisma.sql`u."itemId" = ${input.itemId}`);
  if (input.locationId) where.push(Prisma.sql`u."currentLocationId" = ${input.locationId}`);
  if (input.batchId) where.push(Prisma.sql`u."originBatchId" = ${input.batchId}`);
  if (input.originType) {
    const list = Array.isArray(input.originType) ? input.originType : [input.originType];
    if (list.length) where.push(Prisma.sql`u."originType" IN (${Prisma.join(list)})`);
  }
  if (input.receivedSince) where.push(Prisma.sql`u."receivedAt" >= ${input.receivedSince}`);

  const q = String(input.search ?? "").trim();
  if (q) {
    const scan = classifyScan(q);
    const hex = q.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (scan.kind === "UNIT_LABEL") {
      where.push(Prisma.sql`u."id" = ${scan.unitId}`);
    } else if (scan.kind === "CASE_LABEL") {
      where.push(Prisma.sql`u."caseId" IN (SELECT "id" FROM "WarehouseCase" WHERE "code" = ${scan.code})`);
    } else if (scan.kind === "GTIN") {
      // Eight digits are a GTIN-8 or the first 8 characters of a pair id (2 % of ids are all digits): both are searched.
      where.push(
        /^[0-9]{8}$/.test(scan.gtin)
          ? Prisma.sql`(u."itemId" IN (SELECT "itemId" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "value" = ${scan.gtin}) OR u."id" LIKE ${`${scan.gtin}%`})`
          : Prisma.sql`u."itemId" IN (
        SELECT "itemId" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "value" = ${scan.gtin})`
      );
    } else if (/^[0-9a-fA-F-]{4,36}$/.test(q) && hex.length >= 4 && /^[0-9a-f]+$/.test(hex)) {
      // Short ref (75D2-7E3F) or UUID prefix: indexed prefix search on the id.
      const prefix = hex.length > 8 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}`.replace(/-$/, "") : hex;
      where.push(Prisma.sql`u."id" LIKE ${`${prefix}%`}`);
    } else {
      const terms = q.toLowerCase().replace(/[%_\\]/g, "").split(/\s+/).filter(Boolean).slice(0, 6);
      for (const t of terms) where.push(Prisma.sql`i."searchText" LIKE ${`%${t}%`}`);
    }
  }
  return where;
}

/** Largest internal export in one file. Above it the export is refused, never cut short (C38). */
export const STOCK_EXPORT_MAX_ROWS = 250_000;

/**
 * CSV of the stock matching the list filters, read page by page with the list's own keyset.
 * A file that would leave rows out is refused with the limit: a statement is complete or absent.
 */
export async function exportStockCsv(
  conn: WarehouseConn,
  filters: Omit<ListUnitsInput, "limit" | "cursor">,
  maxRows = STOCK_EXPORT_MAX_ROWS
): Promise<{ csv: string; rows: number }> {
  const rows: unknown[][] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: { items: UnitSummary[]; nextCursor: string | null } = await listUnits(conn, { ...filters, limit: 200, cursor });
    for (const u of page.items) {
      rows.push([u.labelCode, u.shortRef, u.itemGtin ?? "", u.itemBrand ?? "", u.itemName ?? "", u.itemStyleCode ?? "", u.itemSizeLabel ?? "", u.ownerKind, u.ownerName ?? "", u.currentSiteCode ?? "", u.currentLocationCode ?? "", u.presence, u.qcState, u.saleState, u.condition, u.receivedAt]);
    }
    if (rows.length > maxRows) {
      throw invalid(`Export limité à ${maxRows.toLocaleString("fr-CH")} lignes. Filtrer par site, propriétaire ou présence, puis exporter chaque partie.`, { maxRows });
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const csv = toCsv(["code_etiquette", "ref_courte", "gtin", "marque", "modele", "ref_modele", "pointure", "proprietaire", "partenaire", "site", "emplacement", "presence", "controle", "vente", "etat", "recu_le"], rows);
  return { csv, rows: rows.length };
}

/** Server-side paginated list — never returns a whole stock. */
export async function listUnits(
  conn: WarehouseConn,
  input: ListUnitsInput
): Promise<{ items: UnitSummary[]; nextCursor: string | null }> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const where = unitFilters(input);
  if (input.cursor) {
    const [at, id] = input.cursor.split("|");
    const date = new Date(at);
    if (!Number.isNaN(date.getTime()) && id) {
      where.push(Prisma.sql`(u."receivedAt", u."id") < (${date}, ${id})`);
    }
  }
  const rows = await conn.$queryRaw<UnitSummaryDb[]>(Prisma.sql`
    ${UNIT_SELECT}
    ${where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty}
    ORDER BY u."receivedAt" DESC, u."id" DESC
    LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toUnitSummary),
    nextCursor: rows.length > limit && last ? `${new Date(last.receivedAt).toISOString()}|${last.id}` : null,
  };
}

export type ItemAggregate = {
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemStyleCode: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  ownerName: string | null;
  total: number;
  present: number;
  shelved: number;
  toPutAway: number;
  qcPending: number;
  quarantine: number;
  /** Pairs that really are for sale: on site, checked, not blocked, not reserved, and priced when they are a depositor's. */
  sellable: number;
  missing: number;
};

/** Stock aggregated by variant + owner (SQL aggregation, paginated by offset on a bounded group list). */
export async function aggregateUnitsByItem(
  conn: WarehouseConn,
  input: ListUnitsInput & { offset?: number }
): Promise<{ items: ItemAggregate[]; hasMore: boolean }> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const offset = Math.max(0, input.offset ?? 0);
  const where = unitFilters(input);
  if (!input.presence) where.push(Prisma.sql`u."presence" <> 'OUT'`);
  const rows = await conn.$queryRaw<ItemAggregate[]>(Prisma.sql`
    SELECT u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode",
           i."sizeLabel" AS "itemSizeLabel", i."imageUrl" AS "itemImageUrl",
           u."ownerKind", u."ownerPartnerId", p."name" AS "ownerName",
           count(*)::int AS "total",
           count(*) FILTER (WHERE u."presence" = 'PRESENT')::int AS "present",
           count(*) FILTER (WHERE u."presence" = 'PRESENT' AND l."kind" IN ('LEVEL', 'STORAGE'))::int AS "shelved",
           count(*) FILTER (WHERE u."presence" = 'PRESENT' AND l."kind" IN ('RECEIVING', 'CART'))::int AS "toPutAway",
           count(*) FILTER (WHERE u."qcState" = 'PENDING')::int AS "qcPending",
           count(*) FILTER (WHERE u."qcState" = 'QUARANTINE')::int AS "quarantine",
           -- Same rule as pairChoice.pairSaleBlocker: only « bloquée » keeps a pair out, a depositor's pair needs its price.
           count(*) FILTER (WHERE u."presence" = 'PRESENT' AND u."qcState" = 'PASSED' AND u."saleState" <> 'BLOCKED'
             AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" sa WHERE sa."unitId" = u."id" AND sa."status" = 'ACTIVE')
             AND (u."ownerKind" = 'OWN' OR (u."ownerKind" = 'PARTNER' AND p."active"
               AND EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" ag WHERE ag."partnerId" = u."ownerPartnerId" AND ag."status" = 'ACTIVE')
               AND EXISTS (SELECT 1 FROM "WarehouseUnitPrice" pr WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED' AND pr."publicPrice" > 0)
             )))::int AS "sellable",
           count(*) FILTER (WHERE u."presence" = 'MISSING')::int AS "missing"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
    LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    ${where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty}
    GROUP BY u."itemId", i."name", i."brand", i."styleCode", i."sizeLabel", i."imageUrl", u."ownerKind", u."ownerPartnerId", p."name"
    ORDER BY i."name", i."sizeLabel", u."itemId", u."ownerPartnerId" NULLS FIRST
    LIMIT ${limit + 1} OFFSET ${offset}`);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

export type UnitDetail = {
  unit: UnitSummary & { conditionNote: string | null; agreementId: string | null; historyArchivedAt: string | null; historyArchiveRef: string | null };
  labelCodes: { code: string; format: string; isOriginal: boolean; issuedAt: string; note: string | null }[];
  externalRefs: { namespace: string; value: string; note: string | null }[];
  /** GTIN aliases of the pair's item (primary first): every code that resolves to it when scanned. */
  itemGtins: { gtin: string; primary: boolean; linkedAt: string }[];
  movements: {
    id: string;
    seq: string;
    type: MovementType;
    fromLocationCode: string | null;
    toLocationCode: string | null;
    fromSiteCode: string | null;
    toSiteCode: string | null;
    changes: unknown;
    reason: string | null;
    note: string | null;
    operatorName: string | null;
    actorRole: string | null;
    stationCode: string | null;
    observedAt: string;
    createdAt: string;
  }[];
  activeTask: { id: string; status: string; proposedLocationCode: string | null; proposedLocationShortCode: string | null; holdReason: string | null } | null;
  prices: {
    id: string;
    status: string;
    source: string;
    currency: string;
    publicPrice: string | null;
    sellerNet: string | null;
    fees: string | null;
    margin: string | null;
    basisAmount: string | null;
    basisRef: string | null;
    factor: string | null;
    note: string | null;
    createdAt: string;
  }[];
  allocations: { id: string; channel: string; orderRef: string; status: string; createdAt: string }[];
  openExceptions: { id: string; type: string; createdAt: string }[];
  printJobs: { id: string; status: string; isReprint: boolean; reason: string | null; stationCode: string | null; printerName: string | null; createdAt: string; lastError: string | null }[];
  /** The receiving batch is still open: this scan can be cancelled (a double scan of the same box). */
  scanVoidable: boolean;
};

/** Full staff view of one pair. Read-only: opening an old pair never puts it back in stock. */
export async function getUnitDetail(conn: WarehouseConn, unitId: string): Promise<UnitDetail> {
  const summary = await getUnitSummary(conn, unitId);
  const extra = await conn.$queryRaw<
    { conditionNote: string | null; agreementId: string | null; historyArchivedAt: Date | null; historyArchiveRef: string | null }[]
  >(Prisma.sql`SELECT "conditionNote", "agreementId", "historyArchivedAt", "historyArchiveRef" FROM "WarehouseUnit" WHERE "id" = ${unitId}`);
  const [labelCodes, externalRefs, movements, tasks, prices, allocations, exceptions, printJobs] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "code", "format", "isOriginal", "issuedAt", "note" FROM "WarehouseLabelCode" WHERE "unitId" = ${unitId} ORDER BY "issuedAt"`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "namespace", "value", "note" FROM "WarehouseUnitExternalRef" WHERE "unitId" = ${unitId} ORDER BY "createdAt"`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT m."id", m."seq"::text AS "seq", m."type", fl."code" AS "fromLocationCode", tl."code" AS "toLocationCode",
             fs."code" AS "fromSiteCode", ts."code" AS "toSiteCode", m."changes", m."reason", m."note",
             o."name" AS "operatorName", m."actorRole", st."code" AS "stationCode", m."observedAt", m."createdAt"
      FROM "WarehouseMovement" m
      LEFT JOIN "WarehouseLocation" fl ON fl."id" = m."fromLocationId"
      LEFT JOIN "WarehouseLocation" tl ON tl."id" = m."toLocationId"
      LEFT JOIN "WarehouseSite" fs ON fs."id" = m."fromSiteId"
      LEFT JOIN "WarehouseSite" ts ON ts."id" = m."toSiteId"
      LEFT JOIN "WarehouseOperator" o ON o."id" = m."operatorId"
      LEFT JOIN "WarehouseStation" st ON st."id" = m."stationId"
      WHERE m."unitId" = ${unitId} ORDER BY m."seq" DESC LIMIT 200`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT t."id", t."status", pl."code" AS "proposedLocationCode", pl."shortCode" AS "proposedLocationShortCode", t."holdReason"
      FROM "WarehousePutawayTask" t LEFT JOIN "WarehouseLocation" pl ON pl."id" = t."proposedLocationId"
      WHERE t."unitId" = ${unitId} AND t."status" IN ('PENDING', 'RESERVED') LIMIT 1`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "status", "source", "currency", "publicPrice"::text, "sellerNet"::text, "fees"::text, "margin"::text,
             "basisAmount"::text, "basisRef", "factor"::text, "note", "createdAt"
      FROM "WarehouseUnitPrice" WHERE "unitId" = ${unitId} ORDER BY "createdAt" DESC LIMIT 20`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "channel", "orderRef", "status", "createdAt" FROM "WarehouseSaleAllocation"
      WHERE "unitId" = ${unitId} ORDER BY "createdAt" DESC LIMIT 20`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "type", "createdAt" FROM "WarehouseException" WHERE "unitId" = ${unitId} AND "status" = 'OPEN' ORDER BY "createdAt" DESC`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT j."id", j."status", j."isReprint", j."reason", st."code" AS "stationCode", pr."name" AS "printerName", j."createdAt", j."lastError"
      FROM "WarehousePrintJob" j
      LEFT JOIN "WarehouseStation" st ON st."id" = j."stationId"
      LEFT JOIN "WarehousePrinter" pr ON pr."id" = j."printerId"
      WHERE j."objectType" = 'UNIT' AND j."objectId" = ${unitId} ORDER BY j."createdAt" DESC LIMIT 20`),
  ]);
  const dates = <T extends Record<string, any>>(rows: T[], keys: string[]) =>
    rows.map((r) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, iso(r[k])])) }));
  return {
    unit: {
      ...summary,
      conditionNote: extra[0]?.conditionNote ?? null,
      agreementId: extra[0]?.agreementId ?? null,
      historyArchivedAt: iso(extra[0]?.historyArchivedAt),
      historyArchiveRef: extra[0]?.historyArchiveRef ?? null,
    },
    labelCodes: dates(labelCodes, ["issuedAt"]) as UnitDetail["labelCodes"],
    externalRefs,
    itemGtins: await listItemGtins(conn, summary.itemId),
    movements: dates(movements, ["observedAt", "createdAt"]) as UnitDetail["movements"],
    activeTask: tasks[0] ?? null,
    prices: dates(prices, ["createdAt"]) as UnitDetail["prices"],
    allocations: dates(allocations, ["createdAt"]) as UnitDetail["allocations"],
    openExceptions: dates(exceptions, ["createdAt"]) as UnitDetail["openExceptions"],
    printJobs: dates(printJobs, ["createdAt"]) as UnitDetail["printJobs"],
    scanVoidable: await scanVoidable(conn, unitId),
  };
}

/** True while the pair's receiving batch is still open and the scan has not already been cancelled. */
async function scanVoidable(conn: WarehouseConn, unitId: string): Promise<boolean> {
  const rows = await conn.$queryRaw<{ ok: boolean }[]>(Prisma.sql`
    SELECT true AS ok FROM "WarehouseUnit" u
    JOIN "WarehouseBatch" b ON b."id" = u."originBatchId"
    WHERE u."id" = ${unitId} AND b."kind" IN ('RECEIVING', 'STOCK_TAKE') AND b."status" IN ('OPEN', 'PAUSED')
      AND u."presence" <> 'IN_TRANSIT' AND (u."outReason" IS NULL OR u."outReason" = 'OTHER')
      AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE')
      AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN')`);
  return Boolean(rows[0]?.ok);
}

// ───────────────────────────── Scan resolution (read-only) ─────────────────────────────

export type ScanResolution =
  | { kind: "UNIT"; unit: UnitSummary; scannedCode: string; via: "LABEL" | "ALIAS" | "EXTERNAL_REF" | "PREFIX" | "CASE"; case?: CaseView }
  /** A box label with no piece in the box (empty, or retired): the box itself, to refill, move or retire. */
  | { kind: "CASE"; case: CaseView; scannedCode: string; hint: string }
  | { kind: "UNIT_CODE_UNKNOWN"; scannedCode: string; hint: string }
  | { kind: "EXTERNAL_REF_UNKNOWN"; scannedCode: string; hint: string }
  | { kind: "EXTERNAL_REF_AMBIGUOUS"; scannedCode: string; unitIds: string[]; hint: string }
  | { kind: "LOCATION"; location: LocationSummary & { viaAlias: boolean; scannedCode: string } }
  | { kind: "LOCATION_UNKNOWN"; scannedCode: string; hint: string }
  | { kind: "GTIN"; resolution: GtinResolution }
  | { kind: "MANGLED_NUMBER"; raw: string; hint: string }
  | { kind: "EMPTY" }
  | { kind: "UNKNOWN"; raw: string; hint: string };

export type CaseView = {
  id: string;
  code: string;
  initialQty: number;
  itemId: string;
  /** ACTIVE | RETIRED. */
  status: string;
  /** Where the box stands (null: not placed, or retired). */
  locationId: string | null;
  locationCode: string | null;
  locationShortCode: string | null;
  /** Pieces in the box now (PRESENT at its place): what a scan of the box answers. */
  present: number;
  /** The pieces in the box, the representative first. */
  presentUnitIds: string[];
  /** Pieces of the box in stock but not in it (on a cart, at the packing table, put elsewhere). */
  elsewhere: number;
};

/**
 * A box of identical pieces and the piece that stands for it: among the pieces IN the box, the one waiting to be put
 * away, else one not reserved for an order, else any. An empty box has none. Read only.
 */
export async function getCaseView(conn: WarehouseConn, where: { code: string } | { id: string }): Promise<(CaseView & { representativeId: string | null }) | null> {
  type Row = { id: string; code: string; initialQty: number; itemId: string; status: string; locationId: string | null; locationCode: string | null; locationShortCode: string | null };
  const head = Prisma.sql`
    SELECT c."id", c."code", c."initialQty", c."itemId", c."status", c."locationId", l."code" AS "locationCode", l."shortCode" AS "locationShortCode"
    FROM "WarehouseCase" c LEFT JOIN "WarehouseLocation" l ON l."id" = c."locationId"`;
  const rows = await conn.$queryRaw<Row[]>(
    "code" in where ? Prisma.sql`${head} WHERE c."code" = ${String(where.code).trim().toUpperCase()}` : Prisma.sql`${head} WHERE c."id" = ${where.id}`
  );
  const c = rows[0];
  if (!c) return null;
  const units = await conn.$queryRaw<{ id: string; inBox: boolean; hasTask: boolean; allocated: boolean }[]>(Prisma.sql`
    SELECT u."id", (u."currentLocationId" IS NOT DISTINCT FROM ${c.locationId}) AS "inBox",
           EXISTS (SELECT 1 FROM "WarehousePutawayTask" t WHERE t."unitId" = u."id" AND t."status" IN ('PENDING', 'RESERVED')) AS "hasTask",
           EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."unitId" = u."id" AND a."status" = 'ACTIVE') AS "allocated"
    FROM "WarehouseUnit" u WHERE u."caseId" = ${c.id} AND u."presence" = 'PRESENT'
    ORDER BY u."receivedAt", u."id"`);
  const inBox = c.locationId ? units.filter((u) => u.inBox) : [];
  const rep = inBox.find((u) => u.hasTask) ?? inBox.find((u) => !u.allocated) ?? inBox[0] ?? null;
  const presentUnitIds = rep ? [rep.id, ...inBox.filter((u) => u.id !== rep.id).map((u) => u.id)] : [];
  return { ...c, present: inBox.length, presentUnitIds, elsewhere: units.length - inBox.length, representativeId: rep?.id ?? null };
}

/**
 * What is this code? Asks the registries; never writes, never moves anything (a lookup is not
 * a movement). The printed value resolves on every site and after any migration: the registry
 * row is the authority, not the shape of the text.
 */
export async function resolveScan(conn: WarehouseConn, raw: string): Promise<ScanResolution> {
  // A full code retyped from the three printed lines may carry spaces between the lines: same code, no space.
  const compact = String(raw ?? "").replace(/\s+/g, "");
  const scan = classifyScan(/\s/.test(stripScannerTransport(raw)) && classifyScan(compact).kind === "UNIT_LABEL" ? compact : raw);
  switch (scan.kind) {
    case "EMPTY":
      return { kind: "EMPTY" };
    case "CASE_LABEL": {
      const view = await getCaseView(conn, { code: scan.code });
      if (!view) return { kind: "UNIT_CODE_UNKNOWN", scannedCode: scan.code, hint: "Étiquette de boîte absente du registre." };
      const { representativeId, ...box } = view;
      if (box.status !== "ACTIVE") {
        return { kind: "CASE", case: box, scannedCode: scan.code, hint: `Boîte ${box.code} retirée du service : elle ne reçoit plus de pièces.` };
      }
      if (!representativeId) {
        return {
          kind: "CASE",
          case: box,
          scannedCode: scan.code,
          hint: `Boîte ${box.code} vide${box.locationShortCode ? ` (${box.locationShortCode})` : ""} : la remplir ou la déplacer depuis sa fiche (Stock → Boîtes).`,
        };
      }
      return { kind: "UNIT", unit: await getUnitSummary(conn, representativeId), scannedCode: scan.code, via: "CASE", case: box };
    }
    case "UNIT_LABEL":
    case "EXTERNAL_UUID_REF": {
      let reg = await conn.$queryRaw<{ unitId: string; format: string; isOriginal: boolean }[]>(Prisma.sql`
        SELECT "unitId", "format", "isOriginal" FROM "WarehouseLabelCode" WHERE "code" = ${scan.code}`);
      if (!reg[0] && scan.kind === "UNIT_LABEL" && /[YZ]/.test(scan.issuingSiteCode)) {
        // QWERTZ host, QWERTY scanner: Y and Z are swapped in the site suffix. The UUID part is untouched,
        // so the registry row found this way is the one and only pair carrying this UUID.
        const swapped = `${scan.unitId}-${swapYZ(scan.issuingSiteCode)}`;
        reg = await conn.$queryRaw<{ unitId: string; format: string; isOriginal: boolean }[]>(Prisma.sql`
          SELECT "unitId", "format", "isOriginal" FROM "WarehouseLabelCode" WHERE "code" = ${swapped} AND "unitId" = ${scan.unitId}`);
      }
      if (reg[0]) {
        return {
          kind: "UNIT",
          unit: await getUnitSummary(conn, reg[0].unitId),
          scannedCode: scan.code,
          via: reg[0].isOriginal ? "LABEL" : "ALIAS",
        };
      }
      const ext = await conn.$queryRaw<{ unitId: string }[]>(Prisma.sql`
        SELECT DISTINCT "unitId" FROM "WarehouseUnitExternalRef" WHERE "value" = ${scan.code} LIMIT 5`);
      if (ext.length === 1) {
        return { kind: "UNIT", unit: await getUnitSummary(conn, ext[0].unitId), scannedCode: scan.code, via: "EXTERNAL_REF" };
      }
      if (ext.length > 1) {
        return {
          kind: "EXTERNAL_REF_AMBIGUOUS",
          scannedCode: scan.code,
          unitIds: ext.map((e) => e.unitId),
          hint: "Cette référence externe est rattachée à plusieurs paires : arbitrage requis.",
        };
      }
      if (scan.kind === "UNIT_LABEL") {
        return {
          kind: "UNIT_CODE_UNKNOWN",
          scannedCode: scan.code,
          hint: "Code au format paire, absent du registre. Ne pas créer de paire à partir de ce code : ouvrir un écart.",
        };
      }
      return {
        kind: "EXTERNAL_REF_UNKNOWN",
        scannedCode: scan.code,
        hint: "Référence externe (fournisseur / retour) non rattachée. Son suffixe n'est pas interprété.",
      };
    }
    case "LOCATION": {
      const location = (await resolveLocationCode(conn, scan.code)) ?? (/[YZ]/.test(scan.code) ? await resolveLocationCode(conn, swapYZ(scan.code)) : null);
      if (location) return { kind: "LOCATION", location };
      // An old label may look like an address: it is still only a search alias.
      const legacy = await resolveExternalRef(conn, stripScannerTransport(raw));
      if (legacy) return legacy;
      // A short reference such as AB12-34CD (hex letters, digits) is shaped like an address too: ask the pairs.
      const byPrefix = await resolveUnitPrefix(conn, raw);
      if (byPrefix) return byPrefix;
      return { kind: "LOCATION_UNKNOWN", scannedCode: scan.code, hint: "Code au format emplacement, inconnu sur ce système." };
    }
    case "GTIN": {
      // Eight digits can be the first 8 characters of a pair id (the big line of its label) as well as a GTIN-8:
      // a GTIN we know wins; otherwise a single pair with that prefix is the answer.
      if (/^[0-9]{8}$/.test(scan.gtin)) {
        const known = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "value" = ${scan.gtin}`);
        if (known[0].n === 0) {
          const byPrefix = await resolveUnitPrefix(conn, raw);
          if (byPrefix) return byPrefix;
        }
      }
      return { kind: "GTIN", resolution: await resolveGtin(conn, scan.gtin) };
    }
    case "MANGLED_NUMBER": {
      // 3080E121 is the start of a pair id as much as « 3.08E+124 » is a mangled GTIN: a pair id prefix wins.
      const byPrefix = await resolveUnitPrefix(conn, raw);
      if (byPrefix) return byPrefix;
      return {
        kind: "MANGLED_NUMBER",
        raw: scan.raw,
        hint: "Nombre en notation scientifique : le GTIN a été abîmé par un tableur. Rescanner la boîte ou saisir les chiffres.",
      };
    }
    default: {
      // Free text: an old label or a partner reference attached to a pair as an alias (C32).
      const legacy = await resolveExternalRef(conn, scan.raw);
      if (legacy) return legacy;
      // What the operator types when the QR will not scan: the first 8 characters, or the short reference (75D2-7E3F).
      const byPrefix = await resolveUnitPrefix(conn, scan.raw);
      if (byPrefix) return byPrefix;
      return { kind: "UNKNOWN", raw: scan.raw, hint: "Code non reconnu : ni paire, ni emplacement, ni GTIN." };
    }
  }
}

/** Hex characters of a typed pair reference, or null when the text is not one (needs 8 to 32 hex characters, dashes / spaces ignored). */
export function pairPrefixHex(raw: string): string | null {
  const t = stripScannerTransport(raw);
  if (!/^[0-9a-fA-F][0-9a-fA-F\s-]*$/.test(t)) return null;
  const hex = t.replace(/[\s-]/g, "").toLowerCase();
  return hex.length >= 8 && hex.length <= 32 ? hex : null;
}

/**
 * A pair typed by the start of its id: the 8 characters of the big line of the label (`800F1A00-`), the short
 * reference (`800F-1A00`), or any longer start. ONE pair → it; several → an explicit ambiguity (never a guess);
 * none → null. Read only.
 */
async function resolveUnitPrefix(conn: WarehouseConn, raw: string): Promise<ScanResolution | null> {
  const hex = pairPrefixHex(raw);
  if (!hex) return null;
  const sizes = [8, 4, 4, 4, 12];
  const parts: string[] = [];
  let at = 0;
  for (const n of sizes) {
    if (at >= hex.length) break;
    parts.push(hex.slice(at, at + n));
    at += n;
  }
  const prefix = parts.join("-");
  const rows = await conn.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "WarehouseUnit" WHERE "id" LIKE ${`${prefix}%`} ORDER BY "id" LIMIT 6`);
  if (rows.length === 0) return null;
  if (rows.length === 1) return { kind: "UNIT", unit: await getUnitSummary(conn, rows[0].id), scannedCode: prefix, via: "PREFIX" };
  return {
    kind: "EXTERNAL_REF_AMBIGUOUS",
    scannedCode: prefix,
    unitIds: rows.map((r) => r.id),
    hint: "Plusieurs paires commencent par ces caractères : scanner le QR ou taper plus de caractères du code.",
  };
}

/** Exact-match lookup of an external reference. One pair → found; several → explicit choice. Never an identity. */
async function resolveExternalRef(conn: WarehouseConn, value: string): Promise<ScanResolution | null> {
  const v = String(value ?? "").trim();
  if (!v || v.length > 200) return null;
  const ext = await conn.$queryRaw<{ unitId: string }[]>(Prisma.sql`
    SELECT DISTINCT "unitId" FROM "WarehouseUnitExternalRef" WHERE "value" = ${v} LIMIT 5`);
  if (ext.length === 1) return { kind: "UNIT", unit: await getUnitSummary(conn, ext[0].unitId), scannedCode: v, via: "EXTERNAL_REF" };
  if (ext.length > 1) {
    return {
      kind: "EXTERNAL_REF_AMBIGUOUS",
      scannedCode: v,
      unitIds: ext.map((e) => e.unitId),
      hint: "Cette référence externe est rattachée à plusieurs paires : arbitrage requis.",
    };
  }
  return null;
}

// ───────────────────────────── Write primitives ─────────────────────────────

export type UnitRow = {
  id: string;
  labelCode: string;
  issuingSiteId: string;
  issuingSiteCode: string;
  itemId: string;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  agreementId: string | null;
  originType: UnitOrigin;
  originBatchId: string | null;
  presence: UnitPresence;
  currentSiteId: string | null;
  currentLocationId: string | null;
  qcState: UnitQcState;
  saleState: UnitSaleState;
  condition: UnitCondition;
  boxCondition: BoxCondition;
  boxProfile: string;
  conditionNote: string | null;
  outReason: UnitOutReason | null;
  labelPrintCount: number;
  labelVerifiedAt: Date | null;
  version: number;
  observedAt: Date;
  caseId: string | null;
};

/** Lock one unit for the rest of the transaction. Every gesture locks the unit first, then locations. */
export async function lockUnitTx(tx: WarehouseTx, unitId: string): Promise<UnitRow> {
  if (!isUuidV4(String(unitId ?? "").toLowerCase())) throw notFound("Paire", { unitId });
  const rows = await tx.$queryRaw<UnitRow[]>(Prisma.sql`
    SELECT "id", "labelCode", "issuingSiteId", "issuingSiteCode", "itemId", "ownerKind", "ownerPartnerId", "agreementId",
           "originType", "originBatchId", "presence", "currentSiteId", "currentLocationId", "qcState", "saleState",
           "condition", "boxCondition", "boxProfile", "conditionNote", "outReason", "labelPrintCount", "labelVerifiedAt", "version", "observedAt", "caseId"
    FROM "WarehouseUnit" WHERE "id" = ${unitId.toLowerCase()} FOR UPDATE`);
  if (!rows[0]) throw notFound("Paire", { unitId });
  return rows[0];
}

export function assertExpectedVersion(unit: UnitRow, expectedVersion?: number | null): void {
  if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== unit.version) {
    throw conflict("VERSION_CONFLICT", "La paire a changé depuis l'affichage : relire sa fiche avant de corriger.", {
      expectedVersion,
      currentVersion: unit.version,
    });
  }
}

/**
 * Move one unit of occupancy. Locations are updated in id order (no deadlock between two
 * opposite moves). The destination increment is conditional and atomic: under READ COMMITTED
 * the predicate is re-evaluated after any lock wait, so two stations can never both take the
 * last place.
 *
 * consumeReservation: the unit holds a RESERVED putaway task on `toId` (reserved → occupied).
 * force: record reality (stock-take, found pair, admin correction) even if blocked / over capacity.
 * acceptManualFull: the operator explicitly confirmed putting the pair on a level marked full by hand.
 *
 * W-49: a pair leaving a level marked full by hand clears the mark (a freed place means room again).
 * The released level is noted on the movement written next by applyUnitChangeTx (same transaction).
 */
const releasedFullLevels = new WeakMap<object, { id: string; code: string }[]>();

export async function moveOccupancyTx(
  tx: WarehouseTx,
  input: {
    fromId: string | null;
    toId: string | null;
    consumeReservation?: boolean;
    force?: boolean;
    acceptManualFull?: boolean;
    unitId?: string;
    /**
     * The pair leaves the records, not the shelf (scan cancelled, exit « autre », pair declared missing): nothing was taken
     * off the level, so no place opens. A full level stays full and its capacity shrinks with what it holds.
     */
    correction?: boolean;
  }
): Promise<{ overCapacity: boolean }> {
  let { fromId, toId } = input;
  if (fromId === toId) return { overCapacity: false };
  // A box of pieces takes ONE place of its own (placeCaseTx), whatever it holds: a piece going into it or out of it
  // takes or frees nothing there. A piece of the box standing elsewhere (cart, packing table) counts like a pair.
  // The box row is read FOR SHARE: a box being moved at the same moment waits, so the place read here stays true.
  if (input.unitId) {
    const unit = await tx.$queryRaw<{ caseId: string | null }[]>(Prisma.sql`SELECT "caseId" FROM "WarehouseUnit" WHERE "id" = ${input.unitId}`);
    const caseId = unit[0]?.caseId;
    if (caseId) {
      const box = await tx.$queryRaw<{ locationId: string | null; status: string }[]>(Prisma.sql`
        SELECT "locationId", "status" FROM "WarehouseCase" WHERE "id" = ${caseId} FOR SHARE`);
      const place = box[0]?.status === "ACTIVE" ? box[0].locationId : null;
      if (place) {
        if (fromId === place) fromId = null;
        if (toId === place) toId = null;
        if (fromId === toId) return { overCapacity: false };
      }
    }
  }
  let overCapacity = false;
  const ops = [
    ...(fromId ? [{ id: fromId, dir: -1 as const }] : []),
    ...(toId ? [{ id: toId, dir: 1 as const }] : []),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));

  for (const op of ops) {
    if (op.dir === -1 && input.correction) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseLocation" l
        SET "occupiedCount" = GREATEST(l."occupiedCount" - 1, 0),
            "capacity" = CASE WHEN l."kind" = 'LEVEL' AND l."capacity" IS NOT NULL
                              THEN GREATEST(l."capacity" - 1, GREATEST(l."occupiedCount" - 1, 0) + l."reservedCount") ELSE l."capacity" END,
            "updatedAt" = now()
        FROM (SELECT "id" FROM "WarehouseLocation" WHERE "id" = ${op.id} FOR UPDATE) old
        WHERE l."id" = old."id"`);
      continue;
    }
    if (op.dir === -1) {
      // Rule of 2026-12-26 (Théo): the first pair leaving a level marked full fixes its size at what it held just
      // before (the most it takes); from then on each pair out opens one place, each pair in fills one.
      const left = await tx.$queryRaw<{ code: string; wasFull: boolean }[]>(Prisma.sql`
        UPDATE "WarehouseLocation" l
        SET "occupiedCount" = GREATEST(l."occupiedCount" - 1, 0), "manuallyFull" = false, "fullSetAt" = NULL, "fullReason" = NULL,
            "capacity" = CASE WHEN old."manuallyFull" AND l."kind" = 'LEVEL'
                              THEN GREATEST(COALESCE(l."capacity", 0), old."occupiedCount" + old."reservedCount") ELSE l."capacity" END,
            "capacityConfirmed" = CASE WHEN old."manuallyFull" AND l."kind" = 'LEVEL' THEN true ELSE l."capacityConfirmed" END,
            "updatedAt" = now()
        FROM (SELECT "id", "manuallyFull", "occupiedCount", "reservedCount" FROM "WarehouseLocation" WHERE "id" = ${op.id} FOR UPDATE) old
        WHERE l."id" = old."id"
        RETURNING l."code", old."manuallyFull" AS "wasFull"`);
      if (left[0]?.wasFull) releasedFullLevels.set(tx, [...(releasedFullLevels.get(tx) ?? []), { id: op.id, code: left[0].code }]);
      continue;
    }
    const consume = input.consumeReservation ? 1 : 0;
    // A level's capacity is what it really holds (rule of 2026-12-17: every level is full except
    // where a pair left). A pair squeezed in on confirmation, or recorded by force, grows it, so the
    // next pair that leaves opens exactly one place.
    const updated = await tx.$queryRaw<{ capacity: number | null; occupiedCount: number; reservedCount: number }[]>(Prisma.sql`
      UPDATE "WarehouseLocation" l
      SET "occupiedCount" = l."occupiedCount" + 1,
          "reservedCount" = GREATEST(l."reservedCount" - ${consume}, 0),
          "capacity" = CASE WHEN l."kind" = 'LEVEL' AND l."capacity" IS NOT NULL
                            THEN GREATEST(l."capacity", l."occupiedCount" + 1 + GREATEST(l."reservedCount" - ${consume}, 0)) ELSE l."capacity" END,
          "updatedAt" = now()
      FROM (SELECT "id", "capacity" FROM "WarehouseLocation" WHERE "id" = ${op.id} FOR UPDATE) old
      WHERE l."id" = old."id" AND l."holdsUnits" = true AND l."status" <> 'RETIRED'
        AND (${Boolean(input.force)} OR (
          l."status" = 'ACTIVE'
          AND (${Boolean(input.acceptManualFull)} OR (
            (${levelCapacitySql("l")} IS NULL OR l."occupiedCount" + l."reservedCount" - ${consume} < ${levelCapacitySql("l")})
            AND NOT l."manuallyFull"))))
      RETURNING old."capacity", l."occupiedCount", l."reservedCount"`);
    if (updated.length === 0) {
      const loc = await tx.$queryRaw<{ code: string; shortCode: string; kind: string; status: string; holdsUnits: boolean; capacity: number | null; occupiedCount: number; reservedCount: number; manuallyFull: boolean }[]>(
        Prisma.sql`SELECT "code", "shortCode", "kind", "status", "holdsUnits", "capacity", "occupiedCount", "reservedCount", "manuallyFull" FROM "WarehouseLocation" WHERE "id" = ${op.id}`
      );
      const l = loc[0];
      if (!l) throw notFound("Emplacement");
      if (!l.holdsUnits) throw conflict("LOCATION_NOT_USABLE", `${l.code} est un repère de structure, pas un emplacement de paires.`);
      if (l.status !== "ACTIVE") {
        throw conflict("LOCATION_NOT_USABLE", `${l.code} est ${l.status === "BLOCKED" ? "bloqué" : "retiré"} : choisir un autre emplacement.`, {
          locationStatus: l.status,
        });
      }
      // Full by hand or by count: the operator sees the shelf and may confirm (capacity is learned, not a hard limit).
      if (l.manuallyFull || l.kind === "LEVEL") {
        throw conflict("LEVEL_FULL", `${l.shortCode} est plein (${l.occupiedCount} paire${l.occupiedCount > 1 ? "s" : ""} et aucune place libérée). Confirmer pour y ranger quand même.`, {
          confirm: "acceptManualFull",
          manual: true,
          locationCode: l.code,
          capacity: l.capacity,
          occupiedCount: l.occupiedCount,
          reservedCount: l.reservedCount,
        });
      }
      throw conflict("LEVEL_FULL", `${l.code} est plein (${l.occupiedCount} occupées + ${l.reservedCount} réservées / ${l.capacity}).`, {
        capacity: l.capacity,
        occupiedCount: l.occupiedCount,
        reservedCount: l.reservedCount,
      });
    }
    const u = updated[0];
    if (u.capacity !== null && u.occupiedCount + u.reservedCount > u.capacity) overCapacity = true;
  }
  return { overCapacity };
}

export type MovementInput = {
  type: MovementType;
  reason?: string | null;
  note?: string | null;
  changes?: Record<string, unknown> | null;
  batchId?: string | null;
  taskId?: string | null;
  transferId?: string | null;
  /** When the fact was observed on the floor (defaults to now). */
  observedAt?: Date | null;
};

export type UnitPatch = Partial<
  Pick<
    UnitRow,
    | "itemId"
    | "ownerKind"
    | "ownerPartnerId"
    | "agreementId"
    | "presence"
    | "currentSiteId"
    | "currentLocationId"
    | "qcState"
    | "saleState"
    | "condition"
    | "boxCondition"
    | "boxProfile"
    | "conditionNote"
    | "outReason"
    | "labelVerifiedAt"
  >
> & { labelPrintIncrement?: number; outAt?: Date | null };

/**
 * Write the new current state and its movement together (same transaction, version + 1).
 * Occupancy counters are moved by the caller (moveOccupancyTx) before calling this.
 */
export async function applyUnitChangeTx(
  tx: WarehouseTx,
  unit: UnitRow,
  patch: UnitPatch,
  movement: MovementInput,
  ctx: ActorContext,
  opKey: string | null
): Promise<UnitRow> {
  const lastObserved = new Date(unit.observedAt).getTime();
  // A live gesture is "now"; it never loses against the stored constat because of a clock skew
  // between the application and the database server.
  const observedAt = movement.observedAt ?? new Date(Math.max(Date.now(), lastObserved + 1));
  const movesLocation =
    (patch.currentLocationId !== undefined && patch.currentLocationId !== unit.currentLocationId) ||
    (patch.presence !== undefined && patch.presence !== unit.presence);
  // C43: an explicitly dated, older observation (late sync) must not overwrite a newer confirmed one.
  if (movesLocation && movement.observedAt && observedAt.getTime() < lastObserved) {
    throw conflict("VERSION_CONFLICT", "Un constat plus récent existe déjà pour cette paire : ce relevé antérieur n'écrase pas l'état courant.", {
      currentObservedAt: iso(unit.observedAt),
    });
  }
  const released = releasedFullLevels.get(tx);
  if (released?.length) {
    releasedFullLevels.delete(tx);
    movement = { ...movement, changes: { ...(movement.changes ?? {}), levelFullReleased: released.map((r) => r.code) } };
  }
  const { labelPrintIncrement, ...fields } = patch;
  const next: UnitRow = { ...unit, ...fields, version: unit.version + 1, observedAt: movesLocation ? observedAt : unit.observedAt };
  if (labelPrintIncrement) next.labelPrintCount = unit.labelPrintCount + labelPrintIncrement;

  const updated = await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehouseUnit" SET
      "itemId" = ${next.itemId}, "ownerKind" = ${next.ownerKind}, "ownerPartnerId" = ${next.ownerPartnerId},
      "agreementId" = ${next.agreementId}, "presence" = ${next.presence}, "currentSiteId" = ${next.currentSiteId},
      "currentLocationId" = ${next.currentLocationId}, "qcState" = ${next.qcState}, "saleState" = ${next.saleState},
      "condition" = ${next.condition}, "boxCondition" = ${next.boxCondition}, "boxProfile" = ${next.boxProfile}, "conditionNote" = ${next.conditionNote},
      "outReason" = ${next.outReason},
      "outAt" = ${patch.outAt === undefined ? Prisma.sql`"outAt"` : patch.outAt},
      "labelVerifiedAt" = ${next.labelVerifiedAt}, "labelPrintCount" = ${next.labelPrintCount},
      "version" = ${next.version}, "observedAt" = ${next.observedAt}, "updatedAt" = now()
    WHERE "id" = ${unit.id} AND "version" = ${unit.version}`);
  if (updated !== 1) {
    throw conflict("VERSION_CONFLICT", "La paire a été modifiée par une autre action : réessayer.", { unitId: unit.id });
  }
  await insertMovementTx(tx, {
    unitId: unit.id,
    fromSiteId: unit.currentSiteId,
    fromLocationId: unit.currentLocationId,
    toSiteId: next.currentSiteId,
    toLocationId: next.currentLocationId,
    unitVersion: next.version,
    observedAt,
    movement,
    ctx,
    opKey,
  });
  return next;
}

export async function insertMovementTx(
  tx: WarehouseTx,
  m: {
    unitId: string;
    fromSiteId: string | null;
    fromLocationId: string | null;
    toSiteId: string | null;
    toLocationId: string | null;
    unitVersion: number;
    observedAt: Date;
    movement: MovementInput;
    ctx: ActorContext;
    opKey: string | null;
  }
): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseMovement"
      ("id", "unitId", "type", "fromSiteId", "fromLocationId", "toSiteId", "toLocationId", "changes", "reason", "note",
       "operatorId", "actorRole", "stationId", "batchId", "taskId", "transferId", "opKey", "unitVersion", "observedAt")
    VALUES
      (${randomUUID()}, ${m.unitId}, ${m.movement.type}, ${m.fromSiteId}, ${m.fromLocationId}, ${m.toSiteId}, ${m.toLocationId},
       ${m.movement.changes ? JSON.stringify(m.movement.changes) : null}::jsonb, ${m.movement.reason ?? null}, ${m.movement.note ?? null},
       ${m.ctx.operatorId ?? null}, ${m.ctx.role}, ${m.ctx.stationId ?? null}, ${m.movement.batchId ?? null},
       ${m.movement.taskId ?? null}, ${m.movement.transferId ?? null}, ${m.opKey}, ${m.unitVersion}, ${m.observedAt})`);
}

/**
 * One active putaway task per unit (partial unique index). Creates it PENDING when missing; updates the start point
 * otherwise. Lives here (not in putaway.ts) because the control gestures below must be able to open a task too.
 */
export async function ensurePutawayTaskTx(
  tx: WarehouseTx,
  input: { unitId: string; siteId: string; batchId: string | null; fromLocationId: string; fromKind: LocationKind },
  ctx: ActorContext
): Promise<string> {
  const cartLocationId = input.fromKind === "CART" ? input.fromLocationId : null;
  const existing = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehousePutawayTask" WHERE "unitId" = ${input.unitId} AND "status" IN ('PENDING', 'RESERVED') FOR UPDATE`);
  if (existing[0]) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehousePutawayTask" SET "fromLocationId" = ${input.fromLocationId}, "cartLocationId" = ${cartLocationId}, "updatedAt" = now()
      WHERE "id" = ${existing[0].id}`);
    return existing[0].id;
  }
  const id = randomUUID();
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehousePutawayTask" ("id", "unitId", "siteId", "batchId", "cartLocationId", "fromLocationId", "operatorId")
    VALUES (${id}, ${input.unitId}, ${input.siteId}, ${input.batchId}, ${cartLocationId}, ${input.fromLocationId}, ${ctx.operatorId ?? null})`);
  return id;
}

/**
 * Cancel the active putaway task of a unit (if any) and give its reserved place back.
 * Used whenever the pair leaves the putaway flow (relocated by hand, missing, quarantine, out).
 */
export async function releaseActiveTaskTx(tx: WarehouseTx, unitId: string, reason: string): Promise<string | null> {
  const tasks = await tx.$queryRaw<{ id: string; status: string; proposedLocationId: string | null }[]>(Prisma.sql`
    UPDATE "WarehousePutawayTask" t
    SET "status" = 'CANCELLED', "cancelReason" = ${reason}, "updatedAt" = now()
    FROM (SELECT "id", "status", "proposedLocationId" FROM "WarehousePutawayTask"
          WHERE "unitId" = ${unitId} AND "status" IN ('PENDING', 'RESERVED') FOR UPDATE) old
    WHERE t."id" = old."id"
    RETURNING t."id", old."status", old."proposedLocationId"`);
  const task = tasks[0];
  if (!task) return null;
  if (task.status === "RESERVED" && task.proposedLocationId) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "reservedCount" = GREATEST("reservedCount" - 1, 0), "updatedAt" = now()
      WHERE "id" = ${task.proposedLocationId}`);
  }
  return task.id;
}

/**
 * A piece leaves alone (sold, voided, missing, out) while its box still waits to be put away: the putaway task goes to
 * another piece of the box left at the same place, so the box stays in the putaway queue.
 */
export async function releaseTaskKeepBoxTx(tx: WarehouseTx, unit: Pick<UnitRow, "id" | "caseId" | "currentLocationId" | "originBatchId">, reason: string, ctx: ActorContext): Promise<string | null> {
  const released = await releaseActiveTaskTx(tx, unit.id, reason);
  if (!released || !unit.caseId || !unit.currentLocationId) return released;
  const next = await tx.$queryRaw<{ id: string; siteId: string; kind: LocationKind }[]>(Prisma.sql`
    SELECT u."id", l."siteId", l."kind" FROM "WarehouseUnit" u JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    WHERE u."caseId" = ${unit.caseId} AND u."id" <> ${unit.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" = ${unit.currentLocationId}
      AND u."qcState" <> 'QUARANTINE'
    ORDER BY u."receivedAt", u."id" LIMIT 1`);
  if (next[0] && (next[0].kind === "RECEIVING" || next[0].kind === "CART")) {
    await ensurePutawayTaskTx(tx, { unitId: next[0].id, siteId: next[0].siteId, batchId: unit.originBatchId, fromLocationId: unit.currentLocationId, fromKind: next[0].kind }, ctx);
  }
  return released;
}

export type CreateUnitInput = {
  siteId: string;
  siteCode: string;
  itemId: string;
  ownerKind: OwnerKind;
  ownerPartnerId?: string | null;
  agreementId?: string | null;
  originType: UnitOrigin;
  originBatchId?: string | null;
  originLineId?: string | null;
  locationId: string;
  /** Record reality even when the level is blocked / over capacity (stock-take). */
  forceOccupancy?: boolean;
  condition?: UnitCondition;
  boxCondition?: BoxCondition;
  /** Box format (STANDARD | LARGE | SMALL | OTHER; empty / AUTO = the rule table, W-50): decides which levels are proposed (A37). */
  boxProfile?: string | null;
  conditionNote?: string | null;
  qcState?: UnitQcState;
  saleState?: UnitSaleState;
  observedAt?: Date | null;
  movementType: "RECEIVE" | "STOCK_TAKE";
  note?: string | null;
  /** Box of identical pieces (createCaseTx) this piece is put in. */
  caseId?: string | null;
  /** Test seam: lets a test force a collision. Production uses the platform generator. */
  generateId?: () => string;
};

/**
 * Issue a new permanent identity: unit row + label registry + issuance journal + first movement,
 * all in the caller's transaction. A UUID collision (unit id or any registered code) is detected
 * by the database and a new UUID is drawn before anything is printed.
 */
export async function createUnitTx(
  tx: WarehouseTx,
  input: CreateUnitInput,
  ctx: ActorContext,
  opKey: string | null
): Promise<{ unit: UnitRow; overCapacity: boolean; collisions: number }> {
  if (input.ownerKind === "PARTNER" && !input.ownerPartnerId) throw invalid("Déposant requis pour une paire de partenaire.");
  if (input.ownerKind !== "PARTNER" && input.ownerPartnerId) throw invalid("Un déposant n'est renseigné que pour une paire de partenaire.");
  assertSiteInPilot(input.siteCode);
  const observedAt = input.observedAt ?? new Date();
  const generate = input.generateId ?? randomUUID;
  // W-50: the operator's choice wins; otherwise the rule table proposes (brand / name / size), STANDARD as a last resort.
  const format = await resolveBoxProfileForUnitTx(tx, { siteId: input.siteId, itemId: input.itemId, explicit: input.boxProfile });

  let unitId: string | null = null;
  let labelCode = "";
  let collisions = 0;
  for (let attempt = 0; attempt < 6 && !unitId; attempt += 1) {
    const candidate = generate().toLowerCase();
    if (!isUuidV4(candidate)) throw new WarehouseError("INVALID_INPUT", "Le générateur n'a pas produit un UUID v4.", 500);
    const code = buildUnitLabelCode(candidate, input.siteCode);
    // The registry also holds aliases: a code that ever designated a pair is never issued again.
    const taken = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseLabelCode" WHERE "code" = ${code}`);
    if (taken[0].n > 0) {
      collisions += 1;
      continue;
    }
    const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO "WarehouseUnit"
        ("id", "labelCode", "issuingSiteId", "issuingSiteCode", "itemId", "ownerKind", "ownerPartnerId", "agreementId",
         "originType", "originBatchId", "originLineId", "presence", "currentSiteId", "currentLocationId",
         "qcState", "saleState", "condition", "boxCondition", "boxProfile", "boxProfileSource", "conditionNote", "observedAt", "receivedAt", "caseId")
      VALUES
        (${candidate}, ${code}, ${input.siteId}, ${input.siteCode}, ${input.itemId}, ${input.ownerKind},
         ${input.ownerPartnerId ?? null}, ${input.agreementId ?? null}, ${input.originType}, ${input.originBatchId ?? null},
         ${input.originLineId ?? null}, 'PRESENT', ${input.siteId}, ${input.locationId},
         ${input.qcState ?? "PENDING"}, ${input.saleState ?? "STORAGE_ONLY"}, ${input.condition ?? "UNKNOWN"},
         ${input.boxCondition ?? "UNKNOWN"}, ${format.profile}, ${format.source}, ${input.conditionNote ?? null}, ${observedAt}, now(), ${input.caseId ?? null})
      ON CONFLICT ("id") DO NOTHING
      RETURNING "id"`);
    if (inserted.length === 0) {
      collisions += 1;
      continue;
    }
    unitId = candidate;
    labelCode = code;
  }
  if (!unitId) throw new WarehouseError("CONFLICT", "Impossible d'attribuer un identifiant unique : réessayer.", 500, { collisions });

  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseLabelCode" ("code", "unitId", "format", "isOriginal", "issuingSiteCode")
    VALUES (${labelCode}, ${unitId}, ${UNIT_LABEL_FORMAT_V1}, true, ${input.siteCode})`);

  // Issuance journal: enough context to find the pair again if the primary disk is lost (C01).
  const payload = {
    v: 1,
    code: labelCode,
    unitId,
    format: UNIT_LABEL_FORMAT_V1,
    issuingSiteCode: input.siteCode,
    itemId: input.itemId,
    ownerKind: input.ownerKind,
    ownerPartnerId: input.ownerPartnerId ?? null,
    originType: input.originType,
    originBatchId: input.originBatchId ?? null,
    locationId: input.locationId,
    issuedAt: new Date().toISOString(),
  };
  const payloadJson = JSON.stringify(payload);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseLabelJournal" ("code", "unitId", "payload", "payloadHash")
    VALUES (${labelCode}, ${unitId}, ${payloadJson}::jsonb, ${createHash("sha256").update(payloadJson).digest("hex")})`);

  const { overCapacity } = await moveOccupancyTx(tx, { fromId: null, toId: input.locationId, force: input.forceOccupancy, unitId });

  await insertMovementTx(tx, {
    unitId,
    fromSiteId: null,
    fromLocationId: null,
    toSiteId: input.siteId,
    toLocationId: input.locationId,
    unitVersion: 1,
    observedAt,
    movement: { type: input.movementType, batchId: input.originBatchId ?? null, note: input.note ?? null },
    ctx,
    opKey,
  });

  return { unit: await lockUnitTx(tx, unitId), overCapacity, collisions };
}

// ───────────────────────────── Boxes of identical pieces ─────────────────────────────
//
// A box (WarehouseCase) is a permanent container with ONE label: it stands on one place (`locationId`), always holds
// the same article, and takes one place there whatever it holds — even empty. The pieces in it are WarehouseUnits
// (sales, owners, prices stay per piece) whose currentLocationId is the box's place; they take no place of their own
// (moveOccupancyTx). Lock order: a gesture on a piece locks the piece, then the box; a gesture on the box locks the
// box, then its pieces (a crossing of the two is a deadlock the transaction runner retries).

/** Largest number of pieces put in a box in one gesture. */
export const MAX_CASE_QTY = 200;

export type CaseStatus = "ACTIVE" | "RETIRED";
export type CaseEventType = "CREATE" | "ADD" | "REMOVE" | "COUNT" | "MOVE" | "PRINT" | "RETIRE";

export type CaseRow = {
  id: string;
  code: string;
  siteId: string;
  siteCode: string;
  itemId: string;
  originBatchId: string | null;
  initialQty: number;
  locationId: string | null;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  agreementId: string | null;
  status: CaseStatus;
};

/** Lock a box for the rest of the transaction. */
export async function lockCaseTx(tx: WarehouseTx, where: { id: string } | { code: string }): Promise<CaseRow> {
  const head = Prisma.sql`
    SELECT c."id", c."code", c."siteId", s."code" AS "siteCode", c."itemId", c."originBatchId", c."initialQty", c."locationId",
           c."ownerKind", c."ownerPartnerId", c."agreementId", c."status"
    FROM "WarehouseCase" c JOIN "WarehouseSite" s ON s."id" = c."siteId"`;
  const rows = await tx.$queryRaw<CaseRow[]>(
    "code" in where
      ? Prisma.sql`${head} WHERE c."code" = ${String(where.code ?? "").trim().toUpperCase()} FOR UPDATE OF c`
      : Prisma.sql`${head} WHERE c."id" = ${where.id} FOR UPDATE OF c`
  );
  if (!rows[0]) throw notFound("Boîte");
  return rows[0];
}

/** A new box: its own registered code (printed once for good), its owner, and its place taken on `locationId`. */
export async function createCaseTx(
  tx: WarehouseTx,
  input: {
    siteId: string;
    siteCode: string;
    itemId: string;
    originBatchId: string | null;
    /** Pieces put in it now. 0 only when the box is set up empty (`allowEmpty`). */
    quantity: number;
    locationId: string;
    ownerKind: OwnerKind;
    ownerPartnerId?: string | null;
    agreementId?: string | null;
    allowEmpty?: boolean;
    /** Record reality (stock-take, reception zone): the place is taken even on a full or blocked position. */
    force?: boolean;
    acceptManualFull?: boolean;
  }
): Promise<{ id: string; code: string; overCapacity: boolean }> {
  const min = input.allowEmpty ? 0 : 1;
  if (!Number.isInteger(input.quantity) || input.quantity < min || input.quantity > MAX_CASE_QTY) {
    throw invalid(`Une boîte reçoit de ${min} à ${MAX_CASE_QTY} pièces à la fois.`);
  }
  // Boxes are for our own stock only: a depositor's pieces (or pieces of unknown origin) are labelled one by one,
  // so that nothing can be mixed up between owners.
  if (input.ownerKind !== "OWN") {
    throw conflict("UNIT_STATE_CONFLICT", "Seul notre propre stock se range en boîte : les pièces d'un déposant (ou d'origine inconnue) s'étiquettent une par une.");
  }
  assertSiteInPilot(input.siteCode);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const id = randomUUID().toLowerCase();
    const code = buildCaseCode(id, input.siteCode);
    const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO "WarehouseCase" ("id", "code", "siteId", "itemId", "originBatchId", "initialQty", "locationId", "ownerKind", "ownerPartnerId", "agreementId")
      VALUES (${id}, ${code}, ${input.siteId}, ${input.itemId}, ${input.originBatchId}, ${input.quantity}, ${input.locationId},
              ${input.ownerKind}, ${input.ownerPartnerId ?? null}, ${input.agreementId ?? null})
      ON CONFLICT DO NOTHING RETURNING "id"`);
    if (inserted.length) {
      // The box takes its place before its pieces are created: they find it there and take none.
      const { overCapacity } = await moveOccupancyTx(tx, { fromId: null, toId: input.locationId, force: input.force, acceptManualFull: input.acceptManualFull });
      return { id, code, overCapacity };
    }
  }
  throw new WarehouseError("CONFLICT", "Impossible d'attribuer un code de boîte unique : réessayer.", 500);
}

/**
 * An existing box being refilled: same label, no reprint. Locked so two refills of one box queue up.
 * The pieces added take the box's article; another article named alongside is refused, and so is a retired box.
 */
export async function lockCaseForRefillTx(
  tx: WarehouseTx,
  input: { code: string; siteId: string; itemId?: string | null }
): Promise<CaseRow> {
  const c = await lockCaseTx(tx, { code: input.code });
  if (c.siteId !== input.siteId) throw conflict("SITE_MISMATCH", `${c.code} appartient à un autre site.`);
  if (c.status !== "ACTIVE") throw conflict("UNIT_STATE_CONFLICT", `${c.code} est retirée du service : elle ne reçoit plus de pièces. Créer une nouvelle boîte.`);
  const item = await tx.$queryRaw<{ status: string; mergedIntoId: string | null }[]>(Prisma.sql`
    SELECT "status", "mergedIntoId" FROM "WarehouseItem" WHERE "id" = ${c.itemId}`);
  const itemId = item[0]?.status === "MERGED" && item[0].mergedIntoId ? item[0].mergedIntoId : c.itemId;
  if (input.itemId && input.itemId !== itemId && input.itemId !== c.itemId) {
    throw conflict("CONFLICT", `${c.code} contient un autre article : rien n'a été ajouté.`, { caseItemId: itemId });
  }
  return { ...c, itemId };
}

/** Pieces in the box now: in stock, at the box's place. What a scan of the box answers. */
export async function countCaseInBoxTx(conn: WarehouseConn, caseId: string): Promise<number> {
  const rows = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehouseUnit" u JOIN "WarehouseCase" c ON c."id" = u."caseId"
    WHERE u."caseId" = ${caseId} AND u."presence" = 'PRESENT' AND u."currentLocationId" = c."locationId"`);
  return rows[0]?.n ?? 0;
}

/**
 * A box standing at the reception desk or on a cart is put away as one: one active task, on one of its pieces. Gives
 * it one when none of its pieces has one (`firstNewUnitId` first). Returns the task id; null when the box stands
 * anywhere else (on its shelf: nothing to put away) or holds nothing.
 */
export async function ensureCaseTaskTx(
  tx: WarehouseTx,
  box: Pick<CaseRow, "id" | "locationId">,
  input: { batchId: string | null; firstNewUnitId?: string | null },
  ctx: ActorContext
): Promise<string | null> {
  if (!box.locationId) return null;
  const loc = (await tx.$queryRaw<{ siteId: string; kind: LocationKind }[]>(Prisma.sql`
    SELECT "siteId", "kind" FROM "WarehouseLocation" WHERE "id" = ${box.locationId}`))[0];
  if (!loc || (loc.kind !== "RECEIVING" && loc.kind !== "CART")) return null;
  const existing = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT t."id" FROM "WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    WHERE u."caseId" = ${box.id} AND u."presence" = 'PRESENT' AND u."currentLocationId" = ${box.locationId}
      AND t."status" IN ('PENDING', 'RESERVED') LIMIT 1`);
  if (existing[0]) return existing[0].id;
  const holder =
    input.firstNewUnitId ??
    (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseUnit" WHERE "caseId" = ${box.id} AND "presence" = 'PRESENT' AND "currentLocationId" = ${box.locationId}
        AND "qcState" <> 'QUARANTINE' ORDER BY "receivedAt", "id" LIMIT 1`))[0]?.id ??
    null;
  if (!holder) return null;
  return ensurePutawayTaskTx(tx, { unitId: holder, siteId: loc.siteId, batchId: input.batchId, fromLocationId: box.locationId, fromKind: loc.kind }, ctx);
}

/** The pieces in the box (in stock, at its place), locked in id order. */
export async function lockCasePiecesTx(tx: WarehouseTx, box: Pick<CaseRow, "id" | "locationId">): Promise<UnitRow[]> {
  if (!box.locationId) return [];
  const ids = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehouseUnit"
    WHERE "caseId" = ${box.id} AND "presence" = 'PRESENT' AND "currentLocationId" = ${box.locationId}
    ORDER BY "id" FOR UPDATE`);
  const out: UnitRow[] = [];
  for (const r of ids) out.push(await lockUnitTx(tx, r.id));
  return out;
}

/**
 * The box of a LOCKED piece when the piece is in it (in stock, at the box's place, box in service), locked too;
 * else null. A box only moves with all its pieces locked, so the answer holds for the rest of the transaction.
 */
export async function lockCaseOfPieceTx(tx: WarehouseTx, unit: Pick<UnitRow, "caseId" | "presence" | "currentLocationId">): Promise<CaseRow | null> {
  if (!unit.caseId || unit.presence !== "PRESENT" || !unit.currentLocationId) return null;
  const box = await lockCaseTx(tx, { id: unit.caseId });
  return box.status === "ACTIVE" && box.locationId === unit.currentLocationId ? box : null;
}

/** One line of the box's own journal (append-only). */
export async function insertCaseEventTx(
  tx: WarehouseTx,
  e: {
    caseId: string;
    type: CaseEventType;
    delta?: number;
    quantityAfter: number;
    fromLocationId?: string | null;
    toLocationId?: string | null;
    reason?: string | null;
    note?: string | null;
    details?: Record<string, unknown> | null;
    batchId?: string | null;
    opKey?: string | null;
  },
  ctx: ActorContext
): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseCaseEvent"
      ("id", "caseId", "type", "delta", "quantityAfter", "fromLocationId", "toLocationId", "reason", "note", "details",
       "batchId", "opKey", "operatorId", "actorRole", "stationId")
    VALUES
      (${randomUUID()}, ${e.caseId}, ${e.type}, ${e.delta ?? 0}, ${e.quantityAfter}, ${e.fromLocationId ?? null}, ${e.toLocationId ?? null},
       ${e.reason ?? null}, ${e.note ?? null}, ${e.details ? JSON.stringify(e.details) : null}::jsonb,
       ${e.batchId ?? null}, ${e.opKey ?? null}, ${ctx.operatorId ?? null}, ${ctx.role}, ${ctx.stationId ?? null})`);
}

/**
 * The box changes place (or takes one, or gives its place back with `toLocationId` null): one place moves,
 * whatever the box holds. Its pieces are moved by the caller (moveCaseTx) without touching any counter.
 */
export async function placeCaseTx(
  tx: WarehouseTx,
  box: CaseRow,
  toLocationId: string | null,
  opts: { consumeReservation?: boolean; force?: boolean; acceptManualFull?: boolean } = {}
): Promise<{ overCapacity: boolean }> {
  const fromId = box.status === "ACTIVE" ? box.locationId : null;
  const { overCapacity } = await moveOccupancyTx(tx, { fromId, toId: toLocationId, ...opts });
  await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCase" SET "locationId" = ${toLocationId}, "updatedAt" = now() WHERE "id" = ${box.id}`);
  return { overCapacity };
}

/**
 * The whole box moves: its one place, then every piece in it (one movement each, no counter touched: they stay in
 * the box). Active putaway tasks of its pieces are released, except the one the caller handles (`taskUnitId`).
 */
export async function moveCaseTx(
  tx: WarehouseTx,
  box: CaseRow,
  to: { id: string; siteId: string },
  opts: {
    movement: {
      type: "PUTAWAY" | "RELOCATE" | "FOUND" | "STOCK_TAKE";
      taskId?: string | null;
      batchId?: string | null;
      reason?: string | null;
      note?: string | null;
      changes?: Record<string, unknown> | null;
    };
    consumeReservation?: boolean;
    force?: boolean;
    acceptManualFull?: boolean;
    quarantine?: boolean;
    taskUnitId?: string | null;
  },
  ctx: ActorContext,
  opKey: string
): Promise<{ overCapacity: boolean; pieces: UnitRow[] }> {
  if (box.siteId !== to.siteId) throw conflict("SITE_MISMATCH", "Changement de site : passer par un transfert entre sites.");
  const from = box.locationId;
  const pieces = await lockCasePiecesTx(tx, box);
  const { overCapacity } = await placeCaseTx(tx, box, to.id, { consumeReservation: opts.consumeReservation, force: opts.force, acceptManualFull: opts.acceptManualFull });
  // A piece of this box already standing where the box arrives (taken out earlier, "this piece alone") counted one
  // place of its own there; it is in the box now, which has its own: give that place back.
  if (from !== to.id) {
    const alreadyThere = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseUnit"
      WHERE "caseId" = ${box.id} AND "presence" = 'PRESENT' AND "currentLocationId" = ${to.id} ORDER BY "id" FOR UPDATE`);
    for (let i = 0; i < alreadyThere.length; i += 1) await moveOccupancyTx(tx, { fromId: to.id, toId: null });
  }
  const moved: UnitRow[] = [];
  for (const piece of pieces) {
    if (piece.id !== opts.taskUnitId) await releaseActiveTaskTx(tx, piece.id, "BOX_MOVED");
    moved.push(
      await applyUnitChangeTx(
        tx,
        piece,
        {
          currentLocationId: to.id,
          currentSiteId: to.siteId,
          ...(opts.quarantine ? { qcState: "QUARANTINE" as const, saleState: "BLOCKED" as const } : {}),
        },
        {
          type: opts.movement.type,
          taskId: opts.movement.taskId ?? null,
          batchId: opts.movement.batchId ?? null,
          reason: opts.movement.reason ?? null,
          note: opts.movement.note ?? null,
          changes: { withBox: box.code, ...(opts.movement.changes ?? {}), ...(opts.force ? { forced: true, overCapacity } : {}) },
        },
        ctx,
        opKey
      )
    );
  }
  await insertCaseEventTx(
    tx,
    {
      caseId: box.id,
      type: "MOVE",
      quantityAfter: moved.length,
      fromLocationId: from,
      toLocationId: to.id,
      reason: opts.movement.reason ?? null,
      note: opts.movement.note ?? null,
      batchId: opts.movement.batchId ?? null,
      details: { movement: opts.movement.type, ...(opts.force ? { forced: true } : {}), ...(overCapacity ? { overCapacity: true } : {}) },
      opKey,
    },
    ctx
  );
  box.locationId = to.id;
  return { overCapacity, pieces: moved };
}

// ───────────────────────────── Gestures on an existing unit ─────────────────────────────

/** Box format of a pair: STANDARD | LARGE | SMALL | OTHER (French names accepted). Empty = STANDARD. Anything else is refused. */
export function normalizeBoxProfile(value: string | null | undefined): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "STANDARD";
  const p = parseProfile(raw, false);
  if (!p) throw invalid("Format de boîte : Standard, Grande boîte, Petite boîte ou Autre.");
  return p;
}

type GestureBase = { opKey: string; unitId: string; expectedVersion?: number | null; reason?: string | null; note?: string | null };

function requireReason(reason: string | null | undefined, what: string): string {
  const r = String(reason ?? "").trim();
  if (r.length < 3) throw invalid(`Motif requis pour ${what}.`);
  return r;
}

async function done<E extends Record<string, unknown> = Record<string, never>>(
  tx: WarehouseTx,
  unitId: string,
  extra?: E
): Promise<{ unit: UnitSummary } & E> {
  return { unit: await getUnitSummary(tx, unitId), ...(extra ?? ({} as E)) };
}

/** Control result: PASSED, back to PENDING, or QUARANTINE (always excluded from sale). */
export async function setUnitQcState(
  db: WarehouseDb,
  input: GestureBase & { qcState: UnitQcState },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  if (!["PENDING", "PASSED", "QUARANTINE"].includes(input.qcState)) throw invalid("État de contrôle invalide.");
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_QC", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.qcState === input.qcState) return done(tx, unit.id);
    if (input.qcState === "QUARANTINE") requireReason(input.reason, "une mise en quarantaine");
    // Quarantine removes the sale right; leaving quarantine does not give it back by itself.
    const saleState: UnitSaleState = input.qcState === "QUARANTINE" ? "BLOCKED" : unit.saleState;
    // W-50: a pair in quarantine is not put away, and one released from quarantine must not be forgotten on the cart.
    if (input.qcState === "QUARANTINE") await releaseActiveTaskTx(tx, unit.id, "QUARANTINE");
    // A pair put aside for a defect does not leave for the order that held it: the order takes another pair. It used to
    // stay reserved and passed the picking and packing desks as « réservée pour cette commande ».
    const released = input.qcState === "QUARANTINE" ? await releaseActiveReservationTx(tx, unit.id) : null;
    await applyUnitChangeTx(
      tx,
      unit,
      { qcState: input.qcState, saleState },
      {
        type: "QC",
        reason: input.reason,
        note: input.note,
        changes: { qcState: [unit.qcState, input.qcState], saleState: [unit.saleState, saleState], ...(released ? { releasedAllocationId: released.id, orderRef: released.orderRef } : {}) },
      },
      ctx,
      input.opKey
    );
    if (unit.qcState === "QUARANTINE" && input.qcState !== "QUARANTINE" && unit.presence === "PRESENT" && unit.currentLocationId && unit.currentSiteId) {
      const at = await tx.$queryRaw<{ kind: LocationKind }[]>(Prisma.sql`SELECT "kind" FROM "WarehouseLocation" WHERE "id" = ${unit.currentLocationId}`);
      if (at[0] && (at[0].kind === "RECEIVING" || at[0].kind === "CART")) {
        await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: unit.currentSiteId, batchId: unit.originBatchId, fromLocationId: unit.currentLocationId, fromKind: at[0].kind }, ctx);
      }
    }
    return done(tx, unit.id);
  });
}

/**
 * Sale authorization. Storage-only is the default; authorizing requires a passed control, a
 * confirmed (non provisional) variant, a known owner and — for a deposit — an active agreement
 * that allows sale and a price entered (> 0, depositSale.ts). Lot 1 publishes nothing: this is an
 * internal state only.
 */
export async function setUnitSaleState(
  db: WarehouseDb,
  input: GestureBase & { saleState: UnitSaleState },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  if (!["STORAGE_ONLY", "SALE_AUTHORIZED", "BLOCKED"].includes(input.saleState)) throw invalid("État de vente invalide.");
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_SALE_STATE", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.saleState === input.saleState) return done(tx, unit.id);
    if (input.saleState === "SALE_AUTHORIZED") {
      const blockers: string[] = [];
      if (unit.qcState !== "PASSED") blockers.push("contrôle non validé");
      if (unit.ownerKind === "UNKNOWN") blockers.push("propriétaire à confirmer");
      if (unit.presence !== "PRESENT") blockers.push("paire non présente");
      const item = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT "status" FROM "WarehouseItem" WHERE "id" = ${unit.itemId}`);
      if (item[0]?.status !== "ACTIVE") blockers.push("variante provisoire à confirmer");
      if (unit.ownerKind === "PARTNER") {
        const agreement = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT "id" FROM "WarehouseDepositAgreement"
          WHERE "partnerId" = ${unit.ownerPartnerId} AND "status" = 'ACTIVE' AND "saleAllowed" = true LIMIT 1`);
        if (!agreement[0]) blockers.push("pas d'accord de dépôt actif autorisant la vente");
        // A price must be in force (> 0, set by the partner or staff): nothing is judged about its amount. Keep in step with
        // shipping.withDepositSaleFacts.
        const price = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT "id" FROM "WarehouseUnitPrice"
          WHERE "unitId" = ${unit.id} AND "itemId" = ${unit.itemId} AND "status" = 'VALIDATED' AND "publicPrice" > 0 LIMIT 1`);
        if (!price[0]) blockers.push(DEPOSIT_NO_PRICE);
      }
      if (blockers.length) {
        throw conflict("UNIT_STATE_CONFLICT", `Vente non autorisable : ${blockers.join(", ")}.`, { blockers });
      }
    } else if (input.saleState === "BLOCKED") {
      requireReason(input.reason, "un blocage de vente");
    }
    await applyUnitChangeTx(
      tx,
      unit,
      { saleState: input.saleState },
      { type: "SALE_STATE", reason: input.reason, note: input.note, changes: { saleState: [unit.saleState, input.saleState] } },
      ctx,
      input.opKey
    );
    return done(tx, unit.id);
  });
}

/** Physical condition of the pair and of its box, recorded separately (A18). */
export async function setUnitCondition(
  db: WarehouseDb,
  input: GestureBase & { condition?: UnitCondition; boxCondition?: BoxCondition; boxProfile?: string | null; conditionNote?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_CONDITION", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    const condition = input.condition ?? unit.condition;
    const boxCondition = input.boxCondition ?? unit.boxCondition;
    const explicitProfile = !(input.boxProfile === undefined || input.boxProfile === null);
    const boxProfile = explicitProfile ? normalizeBoxProfile(input.boxProfile) : unit.boxProfile;
    const conditionNote = input.conditionNote === undefined ? unit.conditionNote : input.conditionNote?.trim() || null;
    await applyUnitChangeTx(
      tx,
      unit,
      { condition, boxCondition, boxProfile, conditionNote },
      {
        type: "CONDITION",
        reason: input.reason,
        note: input.note,
        changes: {
          condition: [unit.condition, condition],
          boxCondition: [unit.boxCondition, boxCondition],
          ...(boxProfile !== unit.boxProfile ? { boxProfile: [unit.boxProfile, boxProfile] } : {}),
        },
      },
      ctx,
      input.opKey
    );
    if (explicitProfile && boxProfile !== unit.boxProfile) {
      // W-50 / W-53: set by hand = never rewritten by a rule. The reserved place stays: the format never decides it.
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseUnit" SET "boxProfileSource" = 'MANUAL' WHERE "id" = ${unit.id}`);
    }
    return done(tx, unit.id);
  });
}

/**
 * Owner correction (admin, with reason). The identity and the QR do not change; validated prices
 * are superseded and the sale right goes back to storage-only: nothing agreed with the previous
 * owner is carried over (A02, B47).
 */
export async function changeUnitOwner(
  db: WarehouseDb,
  input: GestureBase & { ownerKind: OwnerKind; ownerPartnerId?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  const reason = requireReason(input.reason, "un changement de propriétaire");
  if (input.ownerKind === "PARTNER" && !input.ownerPartnerId) throw invalid("Déposant requis.");
  const ownerPartnerId = input.ownerKind === "PARTNER" ? (input.ownerPartnerId as string) : null;
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_OWNER", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.ownerKind === input.ownerKind && unit.ownerPartnerId === ownerPartnerId) return done(tx, unit.id);
    if (await lockCaseOfPieceTx(tx, unit)) {
      throw conflict("UNIT_STATE_CONFLICT", "Cette pièce est dans une boîte : la boîte a un seul propriétaire. La sortir de la boîte d'abord (déplacement « cette pièce seule »).");
    }
    if (ownerPartnerId) {
      const p = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${ownerPartnerId}`);
      if (!p[0]) throw notFound("Partenaire");
    }
    const active = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseSaleAllocation" WHERE "unitId" = ${unit.id} AND "status" = 'ACTIVE'`);
    if (active[0]) throw conflict("ALREADY_ALLOCATED", "Paire engagée sur une vente : traiter la réservation avant de changer le propriétaire.");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now()
      WHERE "unitId" = ${unit.id} AND "status" IN ('PROPOSED', 'VALIDATED')`);
    await applyUnitChangeTx(
      tx,
      unit,
      { ownerKind: input.ownerKind, ownerPartnerId, agreementId: null, saleState: unit.saleState === "SALE_AUTHORIZED" ? "STORAGE_ONLY" : unit.saleState },
      {
        type: "OWNER_CHANGE",
        reason,
        note: input.note,
        changes: { ownerKind: [unit.ownerKind, input.ownerKind], ownerPartnerId: [unit.ownerPartnerId, ownerPartnerId] },
      },
      ctx,
      input.opKey
    );
    return done(tx, unit.id);
  });
}

/** The pair's open reservation, given back (the pair is locked by the caller). Null when it holds none. */
async function releaseActiveReservationTx(tx: WarehouseTx, unitId: string): Promise<{ id: string; orderRef: string } | null> {
  const rows = await tx.$queryRaw<{ id: string; orderRef: string }[]>(Prisma.sql`
    UPDATE "WarehouseSaleAllocation" SET "status" = 'RELEASED', "releasedAt" = now(), "updatedAt" = now()
    WHERE "unitId" = ${unitId} AND "status" = 'ACTIVE' RETURNING "id", "orderRef"`);
  return rows[0] ?? null;
}

/**
 * Variant correction (wrong size received, renamed / merged reference — A14, A17). Same UUID,
 * same QR. Prices of the old variant never follow: they are superseded and sale is suspended.
 */
export async function correctUnitItem(
  db: WarehouseDb,
  input: GestureBase & { itemId: string },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  const reason = requireReason(input.reason, "une correction de variante");
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_ITEM", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.itemId === input.itemId) return done(tx, unit.id);
    if (await lockCaseOfPieceTx(tx, unit)) {
      throw conflict("UNIT_STATE_CONFLICT", "Cette pièce est dans une boîte : la boîte ne contient qu'un seul article. La sortir de la boîte d'abord (déplacement « cette pièce seule »).");
    }
    const item = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`SELECT "id", "status" FROM "WarehouseItem" WHERE "id" = ${input.itemId}`);
    if (!item[0] || item[0].status === "MERGED") throw notFound("Article");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now()
      WHERE "unitId" = ${unit.id} AND "status" IN ('PROPOSED', 'VALIDATED')`);
    // W-50: a format that came from a rule follows the corrected variant (size 41 → 47 changes the box); a hand-set one stays.
    const src = (await tx.$queryRaw<{ boxProfileSource: string | null }[]>(Prisma.sql`SELECT "boxProfileSource" FROM "WarehouseUnit" WHERE "id" = ${unit.id}`))[0]?.boxProfileSource ?? null;
    const reformat = src === "RULE" || src === "DEFAULT" ? await suggestBoxProfile(tx, { siteId: unit.currentSiteId ?? unit.issuingSiteId, itemId: input.itemId }) : null;
    const nextProfile = reformat && reformat.profile !== unit.boxProfile ? reformat.profile : unit.boxProfile;
    // The order reserved the variant this pair was believed to be (a 44-45 that is a 42-43): it must not leave for it.
    // The line is free again and takes a pair of the right variant; this pair is free for an order of its own.
    const released = await releaseActiveReservationTx(tx, unit.id);
    await applyUnitChangeTx(
      tx,
      unit,
      { itemId: input.itemId, boxProfile: nextProfile, saleState: unit.saleState === "SALE_AUTHORIZED" ? "STORAGE_ONLY" : unit.saleState },
      {
        type: "ITEM_CORRECTION",
        reason,
        note: input.note,
        changes: {
          itemId: [unit.itemId, input.itemId],
          ...(nextProfile !== unit.boxProfile ? { boxProfile: [unit.boxProfile, nextProfile] } : {}),
          ...(released ? { releasedAllocationId: released.id, orderRef: released.orderRef } : {}),
        },
      },
      ctx,
      input.opKey
    );
    if (reformat && nextProfile !== unit.boxProfile) {
      // W-53: the label changes, the reserved place stays.
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseUnit" SET "boxProfileSource" = ${reformat.source} WHERE "id" = ${unit.id}`);
    }
    return done(tx, unit.id);
  });
}

/**
 * "Paire introuvable" — the pair leaves internal availability explicitly (presence MISSING),
 * its place and any reservation are released, an exception is opened. Nothing is deleted.
 */
export async function markUnitMissing(db: WarehouseDb, input: GestureBase, ctx: ActorContext): Promise<OperationResult<{ unit: UnitSummary; exceptionId: string | null }>> {
  const reason = requireReason(input.reason, "une paire introuvable");
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_MISSING", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.presence === "MISSING") return done(tx, unit.id, { exceptionId: null });
    if (unit.presence !== "PRESENT") {
      throw conflict("UNIT_NOT_PRESENT", "Seule une paire présente peut être déclarée introuvable.", { presence: unit.presence });
    }
    await releaseTaskKeepBoxTx(tx, unit, "MISSING", ctx);
    // Its order must get another pair: a reservation left on a pair nobody finds keeps the line « served », so no
    // other pair is taken for it, and the twin on the shelf stays offered on every channel.
    const released = await releaseActiveReservationTx(tx, unit.id);
    await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: null, unitId: unit.id, correction: true });
    await applyUnitChangeTx(
      tx,
      unit,
      { presence: "MISSING", currentLocationId: null },
      { type: "MARK_MISSING", reason, note: input.note, changes: released ? { releasedAllocationId: released.id, orderRef: released.orderRef } : null },
      ctx,
      input.opKey
    );
    const exceptionId = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseException" ("id", "siteId", "type", "unitId", "locationId", "details", "createdByRole", "createdByOperatorId", "opKey")
      VALUES (${exceptionId}, ${unit.currentSiteId}, 'UNIT_NOT_FOUND', ${unit.id}, ${unit.currentLocationId},
              ${JSON.stringify({ reason, lastLocationId: unit.currentLocationId })}::jsonb, ${ctx.role}, ${ctx.operatorId ?? null}, ${`${input.opKey}:exc`})`);
    return done(tx, unit.id, { exceptionId });
  });
}

/**
 * Two boxes carry the same QR (a label printed twice and stuck on two boxes, or a copied label).
 * The code keeps designating the one recorded pair; it is isolated — sale blocked, putaway task
 * released — and a DUPLICATE_LABEL discrepancy is opened. The second box is then received as a
 * NEW pair with its own UUID; nothing is re-attributed before somebody checked both boxes (A28).
 */
export async function reportDuplicateLabel(
  db: WarehouseDb,
  input: GestureBase & { seenAtLocationId?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary; exceptionId: string }>> {
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_DUPLICATE_LABEL", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    const releasedTaskId = unit.presence === "PRESENT" ? await releaseActiveTaskTx(tx, unit.id, "DUPLICATE_LABEL") : null;
    await applyUnitChangeTx(
      tx,
      unit,
      { saleState: "BLOCKED" },
      {
        type: "SALE_STATE",
        reason: "Étiquette vue sur deux boîtes",
        note: input.note,
        changes: { saleState: [unit.saleState, "BLOCKED"], duplicateLabel: true, releasedTaskId, seenAtLocationId: input.seenAtLocationId ?? null },
      },
      ctx,
      input.opKey
    );
    const exceptionId = await openExceptionTx(
      tx,
      {
        siteId: unit.currentSiteId,
        type: "DUPLICATE_LABEL",
        unitId: unit.id,
        locationId: input.seenAtLocationId ?? unit.currentLocationId,
        rawCode: unit.labelCode,
        details: { note: input.note ?? null, recordedLocationId: unit.currentLocationId, previousSaleState: unit.saleState },
        opKey: `${input.opKey}:dup`,
      },
      ctx
    );
    return done(tx, unit.id, { exceptionId });
  });
}

/**
 * Definitive exit (withdrawn by the depositor, returned to supplier, disposed…). The QR keeps
 * resolving to this record forever; a later re-entry is a new validated entry, not a silent undo.
 * A sale exit (SOLD) belongs to lot 2 and is refused here unless called by the system seam.
 */
export async function markUnitOut(
  db: WarehouseDb,
  input: GestureBase & { outReason: UnitOutReason },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary }>> {
  const reason = requireReason(input.reason, "une sortie de stock");
  if (!["SOLD", "WITHDRAWN", "RETURNED_TO_SUPPLIER", "DISPOSED", "OTHER"].includes(input.outReason)) throw invalid("Motif de sortie invalide.");
  if (ctx.role !== "admin" && ctx.role !== "system") {
    throw new WarehouseError("FORBIDDEN", "La sortie de stock est réservée au gestionnaire.", 403);
  }
  return runOperation(db, { opKey: input.opKey, kind: "UNIT_OUT", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (unit.presence === "OUT") return done(tx, unit.id);
    if (unit.presence === "IN_TRANSIT") {
      // Its transfer line would stay "in transit" for ever and the transfer would never close.
      throw conflict("UNIT_STATE_CONFLICT", "Paire en transit entre sites : la réceptionner ou la déclarer manquante sur le transfert avant la sortie.", { presence: unit.presence });
    }
    const active = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseSaleAllocation" WHERE "unitId" = ${unit.id} AND "status" = 'ACTIVE'`);
    if (active[0] && input.outReason !== "SOLD") {
      throw conflict("ALREADY_ALLOCATED", "Paire engagée sur une vente : traiter la réservation avant la sortie.");
    }
    await releaseTaskKeepBoxTx(tx, unit, "OUT", ctx);
    if (unit.presence === "PRESENT") await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: null, unitId: unit.id, correction: input.outReason === "OTHER" });
    await applyUnitChangeTx(
      tx,
      unit,
      { presence: "OUT", currentLocationId: null, currentSiteId: unit.currentSiteId, outReason: input.outReason, outAt: new Date(), saleState: "BLOCKED" },
      { type: "OUT", reason, note: input.note, changes: { outReason: input.outReason } },
      ctx,
      input.opKey
    );
    return done(tx, unit.id);
  });
}

/** Attach an external reference (supplier return code, StockX order, carrier ref) to a pair. */
export async function addUnitExternalRef(
  db: WarehouseDb,
  input: { unitId: string; namespace: string; value: string; note?: string | null }
): Promise<{ added: boolean }> {
  assertWritesEnabled();
  const namespace = String(input.namespace ?? "").trim().toUpperCase();
  const value = String(input.value ?? "").trim();
  if (!/^[A-Z0-9_]{2,32}$/.test(namespace) || !value || value.length > 200) throw invalid("Référence externe invalide.");
  await getUnitSummary(db, input.unitId);
  const existing = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehouseUnitExternalRef" WHERE "unitId" = ${input.unitId} AND "namespace" = ${namespace} AND "value" = ${value}`);
  if (existing[0]) return { added: false };
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseUnitExternalRef" ("id", "unitId", "namespace", "value", "note")
    VALUES (${randomUUID()}, ${input.unitId}, ${namespace}, ${value}, ${input.note?.trim() || null})`);
  return { added: true };
}
