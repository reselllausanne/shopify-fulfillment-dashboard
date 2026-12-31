import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { countSessionIdleMinutes } from "./config";
import { normalizeGtin, unitShortRef } from "./codes";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { WarehouseError, conflict, invalid, isUniqueViolation, notFound } from "./errors";
import { openExceptionTx, resolveNotFoundTx } from "./exceptions";
import { assertSiteInPilot, assertWritesEnabled, runOperation, type OperationResult } from "./operations";
import { buildPairLabelPayload, enqueuePrintJobTx, type PrintOutcome } from "./printing";
import { ensurePutawayTaskTx } from "./putaway";
import { notifyUnitReceived, notifyUnitVoided } from "./receiveHook";
import type {
  ActorContext,
  BatchFlow,
  BatchKind,
  BatchStatus,
  BoxCondition,
  LocationKind,
  OwnerKind,
  UnitCondition,
  UnitOrigin,
  UnitSummary,
} from "./types";
import {
  applyUnitChangeTx,
  assertExpectedVersion,
  countCaseInBoxTx,
  createCaseTx,
  createUnitTx,
  ensureCaseTaskTx,
  getUnitSummary,
  getUnitSummaries,
  insertCaseEventTx,
  lockCaseForRefillTx,
  lockCaseOfPieceTx,
  lockCasePiecesTx,
  lockCaseTx,
  lockUnitTx,
  MAX_CASE_QTY,
  moveCaseTx,
  moveOccupancyTx,
  placeCaseTx,
  releaseActiveTaskTx,
  releaseTaskKeepBoxTx,
  type CaseRow,
  type UnitRow,
} from "./units";

/**
 * Batches: a stock-take ("reprise" of pairs already on the shelves, with a counting date) or a
 * receiving (new boxes at the table → cart → putaway). Units are born from an observed box —
 * never generated from a theoretical quantity.
 */

const FLOW_ORIGIN: Record<BatchFlow, UnitOrigin> = {
  CONSIGNMENT: "CONSIGNMENT",
  OWN_STOCK: "OWN_STOCK",
  SUPPLIER: "SUPPLIER",
  ORDER_TRANSIT: "ORDER_TRANSIT",
  CUSTOMER_RETURN: "CUSTOMER_RETURN",
};

export type BatchRow = {
  id: string;
  siteId: string;
  siteCode: string;
  reference: string;
  kind: BatchKind;
  flow: BatchFlow;
  title: string | null;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  ownerName: string | null;
  agreementId: string | null;
  supplierName: string | null;
  sourceDocType: string | null;
  sourceDocRef: string | null;
  receivingLocationId: string | null;
  receivingLocationCode: string | null;
  activeLocationId: string | null;
  activeLocationCode: string | null;
  status: BatchStatus;
  countedAt: string | null;
  expectedKnown: boolean;
  notes: string | null;
  closedAt: string | null;
  closeSummary: unknown;
  createdAt: string;
  unitCount: number;
  toPutAwayCount: number;
  openExceptionCount: number;
};

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

const BATCH_SELECT = Prisma.sql`
  SELECT b."id", b."siteId", s."code" AS "siteCode", b."reference", b."kind", b."flow", b."title", b."ownerKind", b."ownerPartnerId",
         p."name" AS "ownerName", b."agreementId", b."supplierName", b."sourceDocType", b."sourceDocRef",
         b."receivingLocationId", rl."code" AS "receivingLocationCode", b."activeLocationId", al."code" AS "activeLocationCode",
         b."status", b."countedAt", b."expectedKnown", b."notes", b."closedAt", b."closeSummary", b."createdAt",
         (SELECT count(*)::int FROM "WarehouseUnit" u WHERE u."originBatchId" = b."id"
            AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN')) AS "unitCount",
         (SELECT count(*)::int FROM "WarehousePutawayTask" t WHERE t."batchId" = b."id" AND t."status" IN ('PENDING', 'RESERVED')) AS "toPutAwayCount",
         (SELECT count(*)::int FROM "WarehouseException" e WHERE e."batchId" = b."id" AND e."status" = 'OPEN') AS "openExceptionCount"
  FROM "WarehouseBatch" b
  JOIN "WarehouseSite" s ON s."id" = b."siteId"
  LEFT JOIN "Partner" p ON p."id" = b."ownerPartnerId"
  LEFT JOIN "WarehouseLocation" rl ON rl."id" = b."receivingLocationId"
  LEFT JOIN "WarehouseLocation" al ON al."id" = b."activeLocationId"`;

const toBatch = (b: any): BatchRow => ({ ...b, countedAt: iso(b.countedAt), closedAt: iso(b.closedAt), createdAt: iso(b.createdAt) });

export async function getBatch(conn: WarehouseConn, batchId: string): Promise<BatchRow> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`${BATCH_SELECT} WHERE b."id" = ${batchId}`);
  if (!rows[0]) throw notFound("Lot", { batchId });
  return toBatch(rows[0]);
}

export async function listBatches(
  conn: WarehouseConn,
  input: { siteId?: string; status?: BatchStatus | BatchStatus[]; kind?: BatchKind; ownerPartnerId?: string; limit?: number }
): Promise<BatchRow[]> {
  const where: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (input.siteId) where.push(Prisma.sql`b."siteId" = ${input.siteId}`);
  if (input.kind) where.push(Prisma.sql`b."kind" = ${input.kind}`);
  if (input.ownerPartnerId) where.push(Prisma.sql`b."ownerPartnerId" = ${input.ownerPartnerId}`);
  if (input.status) {
    const list = Array.isArray(input.status) ? input.status : [input.status];
    if (list.length) where.push(Prisma.sql`b."status" IN (${Prisma.join(list)})`);
  }
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    ${BATCH_SELECT} WHERE ${Prisma.join(where, " AND ")} ORDER BY b."createdAt" DESC LIMIT ${Math.min(200, Math.max(1, input.limit ?? 50))}`);
  return rows.map(toBatch);
}

export type CreateBatchInput = {
  siteId: string;
  kind: BatchKind;
  flow: BatchFlow;
  title?: string | null;
  ownerKind: OwnerKind;
  ownerPartnerId?: string | null;
  supplierName?: string | null;
  sourceDocType?: string | null;
  sourceDocRef?: string | null;
  /** Temporary position where received boxes wait (receiving zone or cart). Required for RECEIVING. */
  receivingLocationId?: string | null;
  /** Counting date of a stock-take. */
  countedAt?: string | Date | null;
  notes?: string | null;
};

export async function createBatch(db: WarehouseDb, input: CreateBatchInput, ctx: ActorContext): Promise<BatchRow> {
  assertWritesEnabled();
  if (!["STOCK_TAKE", "RECEIVING"].includes(input.kind)) throw invalid("Type de lot : reprise (STOCK_TAKE) ou réception (RECEIVING).");
  if (!(input.flow in FLOW_ORIGIN)) throw invalid("Flux d'entrée invalide.");
  if (input.flow === "ORDER_TRANSIT" || input.flow === "CUSTOMER_RETURN") {
    // Explicit, not a silent success: these entries need the order / return link delivered in lots 2–3.
    throw new WarehouseError(
      "INVALID_INPUT",
      "Les arrivages liés à une commande et les retours client se branchent aux lots 2 et 3 (lien commande / dossier de retour). Utiliser Dépôt, Stock propre ou Fournisseur.",
      400
    );
  }
  if (!["OWN", "PARTNER", "UNKNOWN"].includes(input.ownerKind)) throw invalid("Propriétaire invalide.");
  if (input.ownerKind === "PARTNER" && !input.ownerPartnerId) throw invalid("Choisir le déposant.");
  if (input.flow === "CONSIGNMENT" && input.ownerKind !== "PARTNER") throw invalid("Un dépôt appartient à un déposant : choisir le partenaire.");
  if (input.flow === "OWN_STOCK" && input.ownerKind !== "OWN") throw invalid("Stock propre : le propriétaire est Resell Lausanne.");
  if (input.kind === "STOCK_TAKE" && input.ownerKind === "UNKNOWN") {
    throw invalid("Reprise : choisir le propriétaire du lot. Une boîte au propriétaire incertain se signale boîte par boîte.");
  }
  const ownerPartnerId = input.ownerKind === "PARTNER" ? (input.ownerPartnerId as string) : null;
  const countedAt = input.countedAt ? new Date(input.countedAt) : input.kind === "STOCK_TAKE" ? new Date() : null;
  if (countedAt && Number.isNaN(countedAt.getTime())) throw invalid("Date de comptage invalide.");

  return withTx(db, async (tx) => {
    // The reference carries the SITE's business day (its own time zone), not the server's (C34).
    const site = await tx.$queryRaw<{ id: string; code: string; status: string; localDay: string }[]>(Prisma.sql`
      SELECT "id", "code", "status", to_char(now() AT TIME ZONE "timezone", 'YYYYMMDD') AS "localDay"
      FROM "WarehouseSite" WHERE "id" = ${input.siteId}`);
    if (!site[0]) throw notFound("Site");
    assertSiteInPilot(site[0].code);
    if (site[0].status !== "ACTIVE") throw conflict("LOCATION_NOT_USABLE", "Site retiré : aucune nouvelle opération.");
    let agreementId: string | null = null;
    if (ownerPartnerId) {
      const partner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${ownerPartnerId}`);
      if (!partner[0]) throw notFound("Partenaire");
      const agreement = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${ownerPartnerId} AND "status" = 'ACTIVE' LIMIT 1`);
      agreementId = agreement[0]?.id ?? null;
    }
    let receivingLocationId: string | null = null;
    if (input.kind === "RECEIVING") {
      if (!input.receivingLocationId) throw invalid("Choisir la zone de réception ou le chariot où attendent les boîtes.");
      const loc = await tx.$queryRaw<{ id: string; siteId: string; kind: string; status: string; code: string }[]>(Prisma.sql`
        SELECT "id", "siteId", "kind", "status", "code" FROM "WarehouseLocation" WHERE "id" = ${input.receivingLocationId}`);
      if (!loc[0]) throw notFound("Emplacement");
      if (loc[0].siteId !== site[0].id) throw conflict("SITE_MISMATCH", "La zone de réception appartient à un autre site.");
      if (!["RECEIVING", "CART"].includes(loc[0].kind) || loc[0].status !== "ACTIVE") {
        throw conflict("LOCATION_NOT_USABLE", `${loc[0].code} n'est pas une zone de réception ou un chariot actif.`);
      }
      receivingLocationId = loc[0].id;
    }
    const prefix = `${input.kind === "STOCK_TAKE" ? "REP" : "REC"}-${site[0].code}-${site[0].localDay}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const n = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseBatch" WHERE "reference" LIKE ${`${prefix}-%`}`);
      const reference = `${prefix}-${String(n[0].n + 1 + attempt).padStart(3, "0")}`;
      const id = randomUUID();
      const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO "WarehouseBatch"
          ("id", "siteId", "reference", "kind", "flow", "title", "ownerKind", "ownerPartnerId", "agreementId", "supplierName",
           "sourceDocType", "sourceDocRef", "receivingLocationId", "countedAt", "notes", "createdByOperatorId")
        VALUES
          (${id}, ${site[0].id}, ${reference}, ${input.kind}, ${input.flow}, ${input.title?.trim() || null}, ${input.ownerKind},
           ${ownerPartnerId}, ${agreementId}, ${input.supplierName?.trim() || null}, ${input.sourceDocType?.trim() || null},
           ${input.sourceDocRef?.trim() || null}, ${receivingLocationId}, ${countedAt}, ${input.notes?.trim() || null}, ${ctx.operatorId ?? null})
        ON CONFLICT ("reference") DO NOTHING RETURNING "id"`);
      if (inserted[0]) return getBatch(tx, id);
    }
    throw conflict("CONFLICT", "Référence de lot déjà prise : réessayer.");
  });
}

export type BatchLineRow = {
  id: string;
  lineNo: number;
  itemId: string | null;
  itemName: string | null;
  gtin: string | null;
  description: string | null;
  sizeLabel: string | null;
  expectedQty: number | null;
  receivedQty: number;
  externalRef: string | null;
  status: string;
  closeReason: string | null;
};

export async function listBatchLines(conn: WarehouseConn, batchId: string): Promise<BatchLineRow[]> {
  return conn.$queryRaw<BatchLineRow[]>(Prisma.sql`
    SELECT l."id", l."lineNo", l."itemId", i."name" AS "itemName", l."gtin", l."description", l."sizeLabel", l."expectedQty",
           l."receivedQty", l."externalRef", l."status", l."closeReason"
    FROM "WarehouseBatchLine" l LEFT JOIN "WarehouseItem" i ON i."id" = l."itemId"
    WHERE l."batchId" = ${batchId} ORDER BY l."lineNo"`);
}

export type ExpectedLineInput = {
  gtin?: string | null;
  itemId?: string | null;
  description?: string | null;
  sizeLabel?: string | null;
  expectedQty?: number | null;
  externalRef?: string | null;
  importRowId?: string | null;
};

/** Add expected lines (depositor slip, supplier document). GTIN kept as text; quantities may stay unknown. */
export async function addBatchLinesTx(tx: WarehouseTx, batchId: string, lines: ExpectedLineInput[]): Promise<string[]> {
  const batch = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`
    SELECT "id", "status" FROM "WarehouseBatch" WHERE "id" = ${batchId} FOR UPDATE`);
  if (!batch[0]) throw notFound("Lot");
  if (batch[0].status === "CLOSED" || batch[0].status === "CANCELLED") throw conflict("BATCH_NOT_OPEN", "Lot clos : plus de ligne attendue.");
  const max = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT coalesce(max("lineNo"), 0)::int AS n FROM "WarehouseBatchLine" WHERE "batchId" = ${batchId}`);
  let lineNo = max[0].n;
  const ids: string[] = [];
  for (const line of lines) {
    const gtin = line.gtin ? normalizeGtin(String(line.gtin)) : null;
    if (line.gtin && !gtin) throw invalid(`GTIN invalide (8 à 14 chiffres, lu comme texte) : ${String(line.gtin).slice(0, 40)}`);
    if (line.expectedQty !== undefined && line.expectedQty !== null && (!Number.isInteger(line.expectedQty) || line.expectedQty < 0 || line.expectedQty > 100_000)) {
      throw invalid("Quantité attendue : entier positif.");
    }
    if (!gtin && !line.itemId && !line.description?.trim()) throw invalid("Une ligne attendue a besoin d'un GTIN, d'un article ou d'une description.");
    lineNo += 1;
    const id = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseBatchLine" ("id", "batchId", "lineNo", "itemId", "gtin", "description", "sizeLabel", "expectedQty", "externalRef", "importRowId")
      VALUES (${id}, ${batchId}, ${lineNo}, ${line.itemId ?? null}, ${gtin}, ${line.description?.trim().slice(0, 300) || null},
              ${line.sizeLabel?.trim().slice(0, 40) || null}, ${line.expectedQty ?? null}, ${line.externalRef?.trim().slice(0, 120) || null}, ${line.importRowId ?? null})`);
    ids.push(id);
  }
  if (ids.length) {
    await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseBatch" SET "expectedKnown" = true, "updatedAt" = now() WHERE "id" = ${batchId}`);
  }
  return ids;
}

export async function addBatchLines(db: WarehouseDb, batchId: string, lines: ExpectedLineInput[]): Promise<BatchLineRow[]> {
  assertWritesEnabled();
  if (!Array.isArray(lines) || lines.length === 0) throw invalid("Aucune ligne.");
  if (lines.length > 2000) throw invalid("2000 lignes au maximum par ajout.");
  await withTx(db, (tx) => addBatchLinesTx(tx, batchId, lines));
  return listBatchLines(db, batchId);
}

/** Pause / resume / cancel. A paused batch keeps everything; scanning is refused until resumed. */
export async function setBatchStatus(db: WarehouseDb, input: { batchId: string; action: "PAUSE" | "RESUME" | "CANCEL" }): Promise<BatchRow> {
  assertWritesEnabled();
  await withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<{ status: BatchStatus }[]>(Prisma.sql`SELECT "status" FROM "WarehouseBatch" WHERE "id" = ${input.batchId} FOR UPDATE`);
    if (!rows[0]) throw notFound("Lot");
    const status = rows[0].status;
    let next: BatchStatus;
    if (input.action === "PAUSE") {
      if (status === "PAUSED") return;
      if (status !== "OPEN") throw conflict("BATCH_NOT_OPEN", `Lot ${status} : pause impossible.`);
      next = "PAUSED";
    } else if (input.action === "RESUME") {
      if (status === "OPEN") return;
      if (status !== "PAUSED") throw conflict("BATCH_NOT_OPEN", `Lot ${status} : reprise impossible.`);
      next = "OPEN";
    } else if (input.action === "CANCEL") {
      if (status === "CANCELLED") return;
      const units = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseUnit" u WHERE u."originBatchId" = ${input.batchId}
          AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN')`);
      if (units[0].n > 0) throw conflict("CONFLICT", "Ce lot a déjà des paires identifiées : annulez les scans en trop, ou clôturez le lot.");
      if (status === "CLOSED") throw conflict("BATCH_NOT_OPEN", "Lot déjà clos.");
      next = "CANCELLED";
    } else throw invalid("Action inconnue.");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseBatch" SET "status" = ${next}, "updatedAt" = now(),
        "closedAt" = CASE WHEN ${next} = 'CANCELLED' THEN now() ELSE "closedAt" END
      WHERE "id" = ${input.batchId}`);
  });
  return getBatch(db, input.batchId);
}

type OpenBatch = {
  id: string;
  siteId: string;
  siteCode: string;
  kind: BatchKind;
  flow: BatchFlow;
  status: BatchStatus;
  ownerKind: OwnerKind;
  ownerPartnerId: string | null;
  agreementId: string | null;
  receivingLocationId: string | null;
  expectedKnown: boolean;
};

async function requireOpenBatchTx(tx: WarehouseTx, batchId: string, kind: BatchKind): Promise<OpenBatch> {
  // FOR SHARE: scans of the same batch run in parallel, but never across a close.
  const rows = await tx.$queryRaw<OpenBatch[]>(Prisma.sql`
    SELECT b."id", b."siteId", s."code" AS "siteCode", b."kind", b."flow", b."status", b."ownerKind", b."ownerPartnerId",
           b."agreementId", b."receivingLocationId", b."expectedKnown"
    FROM "WarehouseBatch" b JOIN "WarehouseSite" s ON s."id" = b."siteId" WHERE b."id" = ${batchId} FOR SHARE OF b`);
  const b = rows[0];
  if (!b) throw notFound("Lot", { batchId });
  if (b.kind !== kind) {
    throw conflict("BATCH_NOT_OPEN", kind === "RECEIVING" ? "Ce lot est une reprise : scanner d'abord le niveau." : "Ce lot est une réception, pas une reprise.");
  }
  if (b.status !== "OPEN") {
    throw conflict("BATCH_NOT_OPEN", b.status === "PAUSED" ? "Lot en pause : le reprendre avant de scanner." : "Lot clos : aucune nouvelle boîte.", { status: b.status });
  }
  return b;
}

// ───────────────────────────── Receiving ─────────────────────────────

export type ReceiveUnitInput = {
  opKey: string;
  batchId: string;
  /** Variant received. May be omitted when refilling a box (`caseCode`): the box gives it. */
  itemId?: string | null;
  /** Expected line confirmed by the operator (otherwise matched on the variant). */
  lineId?: string | null;
  /** Override of the batch's temporary position (another cart). */
  locationId?: string | null;
  condition?: UnitCondition;
  boxCondition?: BoxCondition;
  conditionNote?: string | null;
  /** Box format (STANDARD by default, LARGE…): only compatible levels are proposed (A37). */
  boxProfile?: string | null;
  /** Doubt on the content / state: the pair is created in quarantine state and gets no putaway task. */
  hold?: boolean;
  /** Ask for the pair label on the active station (default true). */
  print?: boolean;
  /** Identical pieces in this box (default 1). Above 1: one box label, one unit per piece. */
  quantity?: number | null;
  /** New box even for a single piece (the box is permanent, refilled later). */
  asBox?: boolean;
  /** Existing box being refilled: the pieces join it, nothing is printed (its label is already on it). */
  caseCode?: string | null;
};

export type ReceiveUnitResult = {
  unit: UnitSummary;
  print: PrintOutcome;
  taskId: string | null;
  line: { id: string; lineNo: number; expectedQty: number | null; receivedQty: number } | null;
  /** SURPLUS when the box matches no expected line of a batch with a known content. */
  exception: { id: string; type: string } | null;
  /** Box received under one label (`unit` is its first new piece). */
  case?: ReceivedCase | null;
};

/**
 * `quantity` pieces just added; `total` = pieces in the box now (at its place); `refilled` = box already existed;
 * `locationShortCode` = where the box stands (a refill puts the pieces straight into it, on its shelf).
 */
export type ReceivedCase = { id: string; code: string; quantity: number; total: number; refilled: boolean; unitIds: string[]; locationShortCode: string | null };

const REFILL_NO_PRINT: PrintOutcome = { status: "NOT_QUEUED", reason: "NO_STATION", message: "Boîte déjà étiquetée : rien à imprimer." };

/**
 * Where the pieces go: into an existing box (refill — straight into it, on its place), into a new box set down at the
 * gesture's position, or loose there (a single pair). `placedHere`: the box took its place at the gesture's position
 * in this gesture (new, or an old box that had none), so it is put away from here as one.
 */
async function boxForPiecesTx(
  tx: WarehouseTx,
  batch: { id: string; siteId: string; siteCode: string; ownerKind: OwnerKind; ownerPartnerId: string | null; agreementId: string | null },
  input: { itemId?: string | null; quantity: number; asBox?: boolean; caseCode?: string | null; locationId: string; force?: boolean; ownerUnknown?: boolean }
): Promise<{ itemId: string; box: CaseRow | null; refilled: boolean; placedHere: boolean; locationId: string }> {
  if (input.caseCode) {
    const c = await lockCaseForRefillTx(tx, { code: input.caseCode, siteId: batch.siteId, itemId: input.itemId });
    // The pieces take the box's owner: a batch of another owner must not fill it (they would be sold under the wrong terms).
    if (!input.ownerUnknown && (c.ownerKind !== batch.ownerKind || (c.ownerPartnerId ?? null) !== (batch.ownerPartnerId ?? null))) {
      throw conflict("CONFLICT", `${c.code} appartient à un autre propriétaire que ce lot : rien n'a été ajouté. Recevoir ces pièces dans une autre boîte.`, { caseOwnerKind: c.ownerKind });
    }
    if (c.locationId) return { itemId: c.itemId, box: c, refilled: true, placedHere: false, locationId: c.locationId };
    // A box recorded before boxes had a place of their own: it takes one where it is refilled.
    await placeCaseTx(tx, c, input.locationId, { force: true });
    return { itemId: c.itemId, box: { ...c, locationId: input.locationId }, refilled: true, placedHere: true, locationId: input.locationId };
  }
  if (!input.itemId) throw invalid("Variante requise.");
  const item = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`SELECT "id", "status" FROM "WarehouseItem" WHERE "id" = ${input.itemId}`);
  if (!item[0] || item[0].status === "MERGED") throw notFound("Article");
  if (!(input.quantity > 1 || input.asBox)) return { itemId: item[0].id, box: null, refilled: false, placedHere: false, locationId: input.locationId };
  const owner = input.ownerUnknown
    ? { ownerKind: "UNKNOWN" as const, ownerPartnerId: null, agreementId: null }
    : { ownerKind: batch.ownerKind, ownerPartnerId: batch.ownerPartnerId, agreementId: batch.agreementId };
  const created = await createCaseTx(tx, {
    siteId: batch.siteId,
    siteCode: batch.siteCode,
    itemId: item[0].id,
    originBatchId: batch.id,
    quantity: input.quantity,
    locationId: input.locationId,
    ...owner,
    force: input.force,
  });
  const box = await lockCaseTx(tx, { id: created.id });
  return { itemId: item[0].id, box, refilled: false, placedHere: true, locationId: input.locationId };
}

/** The box's journal line for pieces put in it by a reception or a count, and the answer's box block. */
async function recordPiecesInBoxTx(
  tx: WarehouseTx,
  target: { box: CaseRow | null; refilled: boolean },
  input: { quantity: number; unitIds: string[]; batchId: string; gesture: "RECEIVE" | "STOCK_TAKE"; opKey: string },
  ctx: ActorContext
): Promise<ReceivedCase | null> {
  const box = target.box;
  if (!box) return null;
  const total = await countCaseInBoxTx(tx, box.id);
  await insertCaseEventTx(
    tx,
    {
      caseId: box.id,
      type: target.refilled ? "ADD" : "CREATE",
      delta: input.quantity,
      quantityAfter: total,
      toLocationId: box.locationId,
      batchId: input.batchId,
      details: { gesture: input.gesture },
      opKey: input.opKey,
    },
    ctx
  );
  const place = box.locationId
    ? (await tx.$queryRaw<{ shortCode: string }[]>(Prisma.sql`SELECT "shortCode" FROM "WarehouseLocation" WHERE "id" = ${box.locationId}`))[0]?.shortCode ?? null
    : null;
  return { id: box.id, code: box.code, quantity: input.quantity, total, refilled: target.refilled, unitIds: input.unitIds, locationShortCode: place };
}

/**
 * One confirmed box = one new permanent identity. The same GTIN scanned for ten boxes gives ten
 * action keys and ten UUIDs; re-sending one key returns the same unit (no duplicate, no second
 * print job).
 */
export async function receiveUnit(db: WarehouseDb, input: ReceiveUnitInput, ctx: ActorContext): Promise<OperationResult<ReceiveUnitResult>> {
  const big = (input.quantity ?? 1) > 1;
  const received = await runOperation(db, { opKey: input.opKey, kind: "RECEIVE_UNIT", request: input, ctx, timeoutMs: big ? 120_000 : undefined }, async (tx) => {
    const batch = await requireOpenBatchTx(tx, input.batchId, "RECEIVING");
    const locationId = input.locationId ?? batch.receivingLocationId;
    if (!locationId) throw invalid("Zone de réception manquante sur le lot.");
    const locRows = await tx.$queryRaw<{ id: string; siteId: string; kind: LocationKind; code: string }[]>(Prisma.sql`
      SELECT "id", "siteId", "kind", "code" FROM "WarehouseLocation" WHERE "id" = ${locationId}`);
    const loc = locRows[0];
    if (!loc) throw notFound("Emplacement");
    if (loc.siteId !== batch.siteId) throw conflict("SITE_MISMATCH", "Cet emplacement appartient à un autre site que le lot.");
    if (!["RECEIVING", "CART", "QUARANTINE"].includes(loc.kind)) {
      throw conflict("WRONG_CODE_TYPE", `${loc.code} : une réception se pose en zone de réception, sur un chariot ou en quarantaine. Le rayon vient au rangement.`);
    }
    const quantity = input.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CASE_QTY) throw invalid(`Quantité de la boîte : de 1 à ${MAX_CASE_QTY} pièces.`);
    // A pair that is not new, or whose box is not perfect, is not for sale as is: it is set aside until the
    // depositor has validated it (condition drives the hold, no second tick for the operator).
    const needsCheck = (input.condition ?? "NEW") !== "NEW" || (input.boxCondition ?? "GOOD") !== "GOOD";
    const hold = Boolean(input.hold) || needsCheck || loc.kind === "QUARANTINE";
    if (input.caseCode && hold) {
      throw conflict("UNIT_STATE_CONFLICT", "Pièces à contrôler : elles ne vont pas dans la boîte. Les recevoir à part, sans la boîte.");
    }
    // A box of identical pieces: one code for the box, one unit per piece, one label printed once for good. A refill
    // puts the pieces straight into the box, on its place: nothing to put away, nothing to print.
    const target = await boxForPiecesTx(tx, batch, { itemId: input.itemId, quantity, asBox: input.asBox, caseCode: input.caseCode, locationId: loc.id });
    const box = target.box;
    const item = await tx.$queryRaw<{ id: string; gtin: string | null }[]>(Prisma.sql`
      SELECT "id", "gtin" FROM "WarehouseItem" WHERE "id" = ${target.itemId}`);

    // Expected line: explicit, else first open line of this variant with room left. Barcodes are compared without
    // their leading zeros (a line announced « 0196… » is the item known as « 196… »), as every other lookup does.
    const takeLine = async (): Promise<{ id: string; lineNo: number; expectedQty: number | null; receivedQty: number } | null> => {
      if (input.lineId) {
        const rows = await tx.$queryRaw<any[]>(Prisma.sql`
          SELECT bl."id", bl."lineNo", bl."expectedQty", bl."receivedQty", bl."status",
                 (bl."itemId" = ${item[0].id} OR (bl."itemId" IS NULL AND bl."gtin" IS NOT NULL AND ltrim(bl."gtin", '0') IN (
                    SELECT ltrim("value", '0') FROM "WarehouseItemAlias" WHERE "itemId" = ${item[0].id} AND "namespace" = 'GTIN'))) AS "sameVariant"
          FROM "WarehouseBatchLine" bl
          WHERE bl."id" = ${input.lineId} AND bl."batchId" = ${batch.id} FOR UPDATE OF bl`);
        if (!rows[0]) throw notFound("Ligne attendue");
        // A line named by hand is still checked: a box is never counted against another variant's line.
        if (rows[0].status !== "OPEN") throw conflict("CONFLICT", `La ligne ${rows[0].lineNo} est close : la boîte n'y est pas rattachée.`, { lineId: rows[0].id });
        if (!rows[0].sameVariant) {
          throw conflict("CONFLICT", `La ligne ${rows[0].lineNo} attend une autre variante que cette boîte. Rien n'a été enregistré.`, { lineId: rows[0].id, wrongVariant: true });
        }
        return rows[0];
      }
      if (!batch.expectedKnown) return null;
      const rows = await tx.$queryRaw<any[]>(Prisma.sql`
        SELECT "id", "lineNo", "expectedQty", "receivedQty" FROM "WarehouseBatchLine"
        WHERE "batchId" = ${batch.id} AND "status" = 'OPEN'
          AND ("itemId" = ${item[0].id} OR ("itemId" IS NULL AND "gtin" IS NOT NULL AND ltrim("gtin", '0') IN (
                SELECT ltrim("value", '0') FROM "WarehouseItemAlias" WHERE "itemId" = ${item[0].id} AND "namespace" = 'GTIN')))
          AND ("expectedQty" IS NULL OR "receivedQty" < "expectedQty")
        ORDER BY "lineNo" LIMIT 1 FOR UPDATE`);
      return rows[0] ?? null;
    };

    const refillBox = box && target.refilled ? box : null;
    let first: UnitRow | null = null;
    let line: { id: string; lineNo: number; expectedQty: number | null; receivedQty: number } | null = null;
    let exception: ReceiveUnitResult["exception"] = null;
    let taskId: string | null = null;
    const unitIds: string[] = [];
    for (let i = 0; i < quantity; i += 1) {
      const pieceLine = await takeLine();
      const surplus = batch.expectedKnown && !pieceLine;
      const { unit } = await createUnitTx(
        tx,
        {
          siteId: batch.siteId,
          siteCode: batch.siteCode,
          itemId: item[0].id,
          // A23: an unexpected box inherits no supposed owner, price or right. A piece put in an existing box takes the
          // box's own owner and terms (the box is one owner's; the surplus check still opens below).
          ownerKind: refillBox ? refillBox.ownerKind : surplus ? "UNKNOWN" : batch.ownerKind,
          ownerPartnerId: refillBox ? refillBox.ownerPartnerId : surplus ? null : batch.ownerPartnerId,
          agreementId: refillBox ? refillBox.agreementId : surplus ? null : batch.agreementId,
          originType: FLOW_ORIGIN[batch.flow],
          originBatchId: batch.id,
          originLineId: pieceLine?.id ?? null,
          locationId: target.locationId,
          condition: input.condition,
          boxCondition: input.boxCondition,
          boxProfile: input.boxProfile,
          conditionNote: input.conditionNote?.trim() || null,
          // The operator just looked at the pair and its box to fill in their state: that IS the control. A pair
          // with a doubt waits in quarantine, an unexpected box waits for its owner; nothing else needs a click.
          qcState: hold ? "QUARANTINE" : surplus ? "PENDING" : "PASSED",
          saleState: hold || surplus ? "BLOCKED" : "STORAGE_ONLY",
          movementType: "RECEIVE",
          caseId: box?.id ?? null,
        },
        ctx,
        input.opKey
      );
      unitIds.push(unit.id);
      first ??= unit;

      if (pieceLine) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "WarehouseBatchLine" SET "receivedQty" = "receivedQty" + 1, "updatedAt" = now() WHERE "id" = ${pieceLine.id}`);
        line = { ...pieceLine, receivedQty: pieceLine.receivedQty + 1 };
      }
      // One surplus check per box, not one per piece.
      if (surplus && !exception) {
        const id = await openExceptionTx(
          tx,
          {
            siteId: batch.siteId,
            type: "SURPLUS",
            unitId: unit.id,
            batchId: batch.id,
            locationId: target.locationId,
            details: { itemId: item[0].id, gtin: item[0].gtin, ...(box ? { caseCode: box.code, quantity } : {}) },
            opKey: `${input.opKey}:surplus`,
          },
          ctx
        );
        exception = { id, type: "SURPLUS" };
      }
    }
    const unit = first!;
    // A single pair is put away from here; a box is put away as one (one task, on one of its pieces) while it stands
    // at the reception desk or on a cart. A box refilled on its shelf has nothing to put away.
    if (!hold) {
      taskId = box
        ? await ensureCaseTaskTx(tx, box, { batchId: batch.id, firstNewUnitId: unit.id }, ctx)
        : await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: batch.siteId, batchId: batch.id, fromLocationId: loc.id, fromKind: loc.kind }, ctx);
    }

    const print: PrintOutcome = target.refilled
      ? REFILL_NO_PRINT
      : input.print === false
        ? { status: "NOT_QUEUED", reason: "NO_STATION", message: "Impression non demandée." }
        : await enqueuePrintJobTx(
            tx,
            {
              siteId: batch.siteId,
              stationId: ctx.stationId,
              labelKind: "PAIR",
              objectType: "UNIT",
              objectId: unit.id,
              labelCode: unit.labelCode,
              payload: await buildPairLabelPayload(tx, unit.id),
              opKey: `${input.opKey}:print`,
            },
            ctx
          );
    return {
      unit: await getUnitSummary(tx, unit.id),
      print,
      taskId,
      line,
      exception,
      case: await recordPiecesInBoxTx(tx, target, { quantity, unitIds, batchId: batch.id, gesture: "RECEIVE", opKey: input.opKey }, ctx),
    };
  });
  // Whoever waits for this pair hears it (receiveHook.ts: its supplier-order line closes by itself). Never throws,
  // not even on a replayed answer stored without its pair: the reception is already committed.
  const unit = received.unit as ReceiveUnitResult["unit"] | undefined;
  if (unit?.id) {
    const facts = (unitId: string) => ({ unitId, batchId: input.batchId, gtin: unit.itemGtin ?? null, size: unit.itemSizeLabel ?? null, actor: ctx.role ?? null });
    await notifyUnitReceived(db, facts(unit.id));
    const rest = (received.case?.unitIds ?? []).filter((id) => id !== unit.id);
    // The other pieces of a box are told in the background, one after the other: the scan does not wait for them.
    if (rest.length) {
      void (async () => {
        for (const id of rest) await notifyUnitReceived(db, facts(id));
      })();
    }
  }
  return received;
}

// ───────────────────────────── Stock-take (reprise) ─────────────────────────────

export type CountSessionView = {
  id: string;
  batchId: string;
  locationId: string;
  locationCode: string;
  locationShortCode: string;
  round: number;
  status: "OPEN" | "CLOSED";
  stationId: string | null;
  stationCode: string | null;
  operatorName: string | null;
  countedUnits: number;
  openedAt: string;
  closedAt: string | null;
  /** Pairs counted in this session. */
  scans: { unitId: string; result: "CREATED" | "FOUND_HERE" | "MOVED_HERE"; scannedAt: string; unit: UnitSummary }[];
  /** Pairs the system places on this level that have not been scanned in this session yet. */
  notYetScanned: UnitSummary[];
};

export async function getCountSession(conn: WarehouseConn, sessionId: string): Promise<CountSessionView> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT cs."id", cs."batchId", cs."locationId", l."code" AS "locationCode", l."shortCode" AS "locationShortCode", cs."round",
           cs."status", cs."stationId", st."code" AS "stationCode", o."name" AS "operatorName", cs."countedUnits", cs."openedAt", cs."closedAt"
    FROM "WarehouseCountSession" cs
    JOIN "WarehouseLocation" l ON l."id" = cs."locationId"
    LEFT JOIN "WarehouseStation" st ON st."id" = cs."stationId"
    LEFT JOIN "WarehouseOperator" o ON o."id" = cs."operatorId"
    WHERE cs."id" = ${sessionId}`);
  const s = rows[0];
  if (!s) throw notFound("Session de comptage");
  // The scans and the pairs not yet scanned are read side by side, then every pair in one read (not one each).
  const [scans, missing] = await Promise.all([
    conn.$queryRaw<{ unitId: string; result: any; createdAt: Date }[]>(Prisma.sql`
    SELECT c."unitId", c."result", c."createdAt" FROM "WarehouseCountScan" c
    WHERE c."sessionId" = ${sessionId}
      AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = c."unitId" AND m."type" = 'VOID_SCAN')
    ORDER BY c."createdAt" DESC LIMIT 500`),
    conn.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT u."id" FROM "WarehouseUnit" u
    WHERE u."currentLocationId" = ${s.locationId} AND u."presence" = 'PRESENT'
      AND NOT EXISTS (SELECT 1 FROM "WarehouseCountScan" c WHERE c."sessionId" = ${sessionId} AND c."unitId" = u."id")
      AND NOT EXISTS (
        SELECT 1 FROM "WarehouseCountScan" prev
        JOIN "WarehouseCountSession" ps ON ps."id" = prev."sessionId"
        WHERE prev."unitId" = u."id" AND ps."locationId" = ${s.locationId} AND ps."status" = 'CLOSED' AND ps."id" <> ${sessionId})
    ORDER BY u."receivedAt" LIMIT 500`),
  ]);
  const [scanUnits, notYetScanned] = await Promise.all([getUnitSummaries(conn, scans.map((sc) => sc.unitId)), getUnitSummaries(conn, missing.map((m) => m.id))]);
  const scanned = scans.map((sc, i) => ({ unitId: sc.unitId, result: sc.result, scannedAt: new Date(sc.createdAt).toISOString(), unit: scanUnits[i] }));
  return {
    ...s,
    openedAt: iso(s.openedAt),
    closedAt: iso(s.closedAt),
    scans: scanned,
    // Derived from the scans (voided ones excluded), never from the stored counter: a stored counter drifts.
    countedUnits: scanned.length,
    notYetScanned,
  };
}

/**
 * Open (or resume) the count of one level for a stock-take batch.
 *
 * One OPEN session per level, enforced by a partial unique index: a second person scanning the
 * same level joins nothing silently — the session is resumed on the same station, or refused
 * with the holder shown (A04) unless `takeOver` is explicit.
 */
export async function openCountSession(
  db: WarehouseDb,
  input: { batchId: string; locationId: string; takeOver?: boolean },
  ctx: ActorContext
): Promise<{ session: CountSessionView; resumed: boolean }> {
  assertWritesEnabled();
  const outcome = await withTx(db, async (tx) => {
    const batch = await requireOpenBatchTx(tx, input.batchId, "STOCK_TAKE");
    const locRows = await tx.$queryRaw<{ id: string; siteId: string; code: string; holdsUnits: boolean; status: string }[]>(Prisma.sql`
      SELECT "id", "siteId", "code", "holdsUnits", "status" FROM "WarehouseLocation" WHERE "id" = ${input.locationId}`);
    const loc = locRows[0];
    if (!loc) throw notFound("Emplacement");
    if (loc.siteId !== batch.siteId) throw conflict("SITE_MISMATCH", "Ce niveau appartient à un autre site que le lot.");
    if (!loc.holdsUnits || loc.status === "RETIRED") throw conflict("LOCATION_NOT_USABLE", `${loc.code} ne peut pas contenir de paires.`);

    const existing = await tx.$queryRaw<{ id: string; batchId: string; stationId: string | null; operatorId: string | null }[]>(Prisma.sql`
      SELECT "id", "batchId", "stationId", "operatorId" FROM "WarehouseCountSession" WHERE "locationId" = ${loc.id} AND "status" = 'OPEN' FOR UPDATE`);
    if (existing[0]) {
      const s = existing[0];
      if (s.batchId !== batch.id) {
        throw conflict("SESSION_CONFLICT", `${loc.code} est en cours de comptage dans un autre lot : le clôturer d'abord.`, { sessionId: s.id, batchId: s.batchId });
      }
      const otherStation = isOtherDesk(s, ctx);
      if (otherStation && !input.takeOver) {
        throw conflict("SESSION_CONFLICT", `${loc.code} est déjà en cours de comptage sur un autre poste. Reprendre la session uniquement si ce poste a arrêté.`, {
          sessionId: s.id,
          stationId: s.stationId,
          takeOver: true,
        });
      }
      if (otherStation || (ctx.operatorId && ctx.operatorId !== s.operatorId)) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "WarehouseCountSession" SET "stationId" = ${otherStation ? (ctx.stationId ?? null) : s.stationId}, "operatorId" = ${ctx.operatorId ?? s.operatorId} WHERE "id" = ${s.id}`);
      }
      // Scanning the level again is the proof of context a stale session asks for (A32).
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCountSession" SET "lastActivityAt" = now() WHERE "id" = ${s.id}`);
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseBatch" SET "activeLocationId" = ${loc.id}, "updatedAt" = now() WHERE "id" = ${batch.id}`);
      return { id: s.id, resumed: true };
    }
    const round = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseCountSession" WHERE "batchId" = ${batch.id} AND "locationId" = ${loc.id}`);
    const id = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseCountSession" ("id", "batchId", "locationId", "round", "operatorId", "stationId")
      VALUES (${id}, ${batch.id}, ${loc.id}, ${round[0].n + 1}, ${ctx.operatorId ?? null}, ${ctx.stationId ?? null})`);
    await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseBatch" SET "activeLocationId" = ${loc.id}, "updatedAt" = now() WHERE "id" = ${batch.id}`);
    return { id, resumed: false };
  }).catch((err) => {
    // Two stations opened the same level at the same instant: the index kept one.
    if (isUniqueViolation(err)) {
      throw conflict("SESSION_CONFLICT", "Ce niveau vient d'être ouvert au comptage sur un autre poste.");
    }
    throw err;
  });
  return { session: await getCountSession(db, outcome.id), resumed: outcome.resumed };
}

type OpenSession = { id: string; batchId: string; locationId: string; round: number; status: string; siteId: string; locationCode: string; locationKind: LocationKind };

/**
 * Is this gesture coming from another desk than the one holding the count (A04)? Another desk is a
 * different paired station, a browser without station against a station's session (or the reverse),
 * or — when neither side is paired — a different identified person. Two unpaired browsers with no
 * operator cannot be told apart: pairing the stations is what makes the rule exact.
 */
function isOtherDesk(session: { stationId: string | null; operatorId: string | null }, ctx: ActorContext): boolean {
  if ((session.stationId ?? null) !== (ctx.stationId ?? null)) return true;
  return !session.stationId && Boolean(session.operatorId) && Boolean(ctx.operatorId) && session.operatorId !== ctx.operatorId;
}

/**
 * Lock the open count session for this gesture (one station counts a level: gestures of a
 * session are serialised) and refresh its activity mark.
 *
 * A32 — a tab left open on yesterday's level: after `countSessionIdleMinutes()` without a scan
 * the gesture is refused with SESSION_STALE and writes nothing; the operator scans the level
 * code again (openCountSession resumes the same session), which proves where they stand.
 */
async function requireOpenSessionTx(tx: WarehouseTx, sessionId: string, ctx: ActorContext): Promise<OpenSession> {
  const rows = await tx.$queryRaw<(OpenSession & { idleSeconds: number; stationId: string | null; operatorId: string | null })[]>(Prisma.sql`
    SELECT cs."id", cs."batchId", cs."locationId", cs."round", cs."status", cs."stationId", cs."operatorId", l."siteId", l."code" AS "locationCode", l."kind" AS "locationKind",
           GREATEST(0, EXTRACT(EPOCH FROM (now() - cs."lastActivityAt")))::int AS "idleSeconds"
    FROM "WarehouseCountSession" cs JOIN "WarehouseLocation" l ON l."id" = cs."locationId"
    WHERE cs."id" = ${sessionId} FOR UPDATE OF cs`);
  if (!rows[0]) throw notFound("Session de comptage");
  if (rows[0].status !== "OPEN") {
    throw conflict("SESSION_CONFLICT", "Cette session de comptage est close : rescanner le niveau pour en ouvrir une nouvelle.");
  }
  // The count was taken over elsewhere: the desk it was taken from stops writing into it.
  if (isOtherDesk(rows[0], ctx)) {
    throw conflict("SESSION_CONFLICT", `Le comptage de ${rows[0].locationCode} a été repris sur un autre poste : rescanner le code du niveau pour le reprendre ici. Rien n'a été enregistré.`, {
      sessionId: rows[0].id,
      locationId: rows[0].locationId,
      locationCode: rows[0].locationCode,
      takenOver: true,
    });
  }
  const idleMinutes = Math.floor(rows[0].idleSeconds / 60);
  if (idleMinutes >= countSessionIdleMinutes()) {
    throw conflict("SESSION_STALE", `Comptage de ${rows[0].locationCode} sans activité depuis ${idleMinutes} min : rescanner le code du niveau pour reprendre. Rien n'a été enregistré.`, {
      sessionId: rows[0].id,
      locationId: rows[0].locationId,
      locationCode: rows[0].locationCode,
      idleMinutes,
    });
  }
  await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCountSession" SET "lastActivityAt" = now() WHERE "id" = ${sessionId}`);
  return rows[0];
}

type DeclaredLine = { id: string; lineNo: number; expectedQty: number | null; receivedQty: number };

/**
 * First open declared line of this variant with room left (A08): a declared quantity — partner
 * statement, historical channel quantity — is only ever COMPARED with what is physically found.
 */
async function takeDeclaredLineTx(tx: WarehouseTx, batchId: string, itemId: string): Promise<DeclaredLine | null> {
  const rows = await tx.$queryRaw<DeclaredLine[]>(Prisma.sql`
    SELECT "id", "lineNo", "expectedQty", "receivedQty" FROM "WarehouseBatchLine"
    WHERE "batchId" = ${batchId} AND "status" = 'OPEN'
      AND ("itemId" = ${itemId} OR ("itemId" IS NULL AND "gtin" IS NOT NULL AND "gtin" IN (
            SELECT "value" FROM "WarehouseItemAlias" WHERE "itemId" = ${itemId} AND "namespace" = 'GTIN')))
      AND ("expectedQty" IS NULL OR "receivedQty" < "expectedQty")
    ORDER BY "lineNo" LIMIT 1 FOR UPDATE`);
  if (!rows[0]) return null;
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehouseBatchLine" SET "receivedQty" = "receivedQty" + 1, "updatedAt" = now() WHERE "id" = ${rows[0].id}`);
  return { ...rows[0], receivedQty: rows[0].receivedQty + 1 };
}

async function recordCountScanTx(tx: WarehouseTx, session: OpenSession, unitId: string, result: "CREATED" | "FOUND_HERE" | "MOVED_HERE"): Promise<boolean> {
  const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    INSERT INTO "WarehouseCountScan" ("id", "sessionId", "batchId", "unitId", "locationId", "round", "result")
    VALUES (${randomUUID()}, ${session.id}, ${session.batchId}, ${unitId}, ${session.locationId}, ${session.round}, ${result})
    ON CONFLICT ("sessionId", "unitId") DO NOTHING RETURNING "id"`);
  if (inserted.length === 0) return false;
  await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCountSession" SET "countedUnits" = "countedUnits" + 1 WHERE "id" = ${session.id}`);
  return true;
}

export type StockTakeCreateInput = {
  opKey: string;
  sessionId: string;
  /** Variant found. May be omitted when adding pieces to a box (`caseCode`). */
  itemId?: string | null;
  condition?: UnitCondition;
  boxCondition?: BoxCondition;
  conditionNote?: string | null;
  /** The box is on the level but its owner is not certain: recorded here, owner UNKNOWN, blocked (A02). */
  ownerUncertain?: boolean;
  boxProfile?: string | null;
  print?: boolean;
  /** Identical pieces in this box (default 1). Above 1: one box label, one unit per piece. */
  quantity?: number | null;
  /** New box even for a single piece. */
  asBox?: boolean;
  /** Existing box found with more pieces: they join it, nothing is printed. */
  caseCode?: string | null;
};

export type StockTakeCreateResult = {
  unit: UnitSummary;
  print: PrintOutcome;
  countedInSession: number;
  /** Declared line this box was compared with (batch with a declared content), else null. */
  line: { id: string; lineNo: number; expectedQty: number | null; receivedQty: number } | null;
  exceptions: { id: string; type: string }[];
  /** Box recorded under one label (`unit` is its first new piece). */
  case?: ReceivedCase | null;
};

/**
 * An unidentified box on the counted level: create its unit AT the level (it is already on the
 * shelf — no putaway task, no reservation), under the batch owner, and print its QR.
 * Reality wins over the configured capacity. A new box in hand is controlled by the scan itself.
 */
export async function stockTakeCreateUnit(db: WarehouseDb, input: StockTakeCreateInput, ctx: ActorContext): Promise<OperationResult<StockTakeCreateResult>> {
  const quantity = input.quantity ?? 1;
  return runOperation(db, { opKey: input.opKey, kind: "STOCK_TAKE_CREATE", request: input, ctx, timeoutMs: quantity > 1 ? 120_000 : undefined }, async (tx) => {
    const session = await requireOpenSessionTx(tx, input.sessionId, ctx);
    const batch = await requireOpenBatchTx(tx, session.batchId, "STOCK_TAKE");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CASE_QTY) throw invalid(`Quantité de la boîte : de 1 à ${MAX_CASE_QTY} pièces.`);
    const uncertain = Boolean(input.ownerUncertain);
    const target = await boxForPiecesTx(tx, batch, {
      itemId: input.itemId,
      quantity,
      asBox: input.asBox,
      caseCode: input.caseCode,
      locationId: session.locationId,
      force: true,
      ownerUnknown: uncertain,
    });
    const box = target.box;
    const item = [{ id: target.itemId }];
    if (box && target.locationId !== session.locationId) {
      // The box is in hand on this level while the system places it elsewhere: the count is the address (A40). It
      // moves here whole, and what it holds is counted with it.
      const { pieces } = await moveCaseTx(
        tx,
        box,
        { id: session.locationId, siteId: session.siteId },
        { force: true, movement: { type: "STOCK_TAKE", batchId: batch.id, reason: "Constat de reprise : adresse réelle (boîte)" } },
        ctx,
        input.opKey
      );
      for (const p of pieces) await recordCountScanTx(tx, session, p.id, "MOVED_HERE");
      target.locationId = session.locationId;
    } else if (box && target.refilled) {
      // The box is in hand here: what it already holds is counted with it (one scan, the whole box).
      for (const p of await lockCasePiecesTx(tx, box)) await recordCountScanTx(tx, session, p.id, "FOUND_HERE");
    }
    const exceptions: { id: string; type: string }[] = [];
    const refillBox = box && target.refilled ? box : null;
    let first: UnitRow | null = null;
    let line: StockTakeCreateResult["line"] = null;
    const unitIds: string[] = [];
    for (let i = 0; i < quantity; i += 1) {
      // A08: compare with the declared list when there is one. Reality wins: an undeclared box is
      // still recorded where it stands, and flagged.
      const pieceLine = await takeDeclaredLineTx(tx, batch.id, item[0].id);
      if (pieceLine) line = pieceLine;
      const undeclared = batch.expectedKnown && !pieceLine;
      const { unit } = await createUnitTx(
        tx,
        {
          siteId: batch.siteId,
          siteCode: batch.siteCode,
          itemId: item[0].id,
          ownerKind: refillBox ? refillBox.ownerKind : uncertain ? "UNKNOWN" : batch.ownerKind,
          ownerPartnerId: refillBox ? refillBox.ownerPartnerId : uncertain ? null : batch.ownerPartnerId,
          agreementId: refillBox ? refillBox.agreementId : uncertain ? null : batch.agreementId,
          originType: "STOCK_TAKE",
          originBatchId: batch.id,
          originLineId: pieceLine?.id ?? null,
          locationId: session.locationId,
          forceOccupancy: true,
          condition: input.condition,
          boxCondition: input.boxCondition,
          boxProfile: input.boxProfile,
          conditionNote: input.conditionNote?.trim() || null,
          saleState: uncertain ? "BLOCKED" : "STORAGE_ONLY",
          // The pair is in hand, on the rack, and the label is stuck now: that is the control.
          qcState: uncertain || (input.condition ?? "NEW") !== "NEW" || (input.boxCondition ?? "GOOD") !== "GOOD" ? "PENDING" : "PASSED",
          movementType: "STOCK_TAKE",
          caseId: box?.id ?? null,
        },
        ctx,
        input.opKey
      );
      unitIds.push(unit.id);
      first ??= unit;
      await recordCountScanTx(tx, session, unit.id, "CREATED");
      // One check per box, not one per piece.
      if (uncertain && i === 0) {
        exceptions.push({
          type: "OWNER_SUSPECT",
          id: await openExceptionTx(tx, { siteId: batch.siteId, type: "OWNER_SUSPECT", unitId: unit.id, batchId: batch.id, locationId: session.locationId, opKey: `${input.opKey}:owner` }, ctx),
        });
      }
      // Scanned onto this level: the count may pass the written capacity. No exception, the pair stays.
      if (undeclared && !exceptions.some((e) => e.type === "SURPLUS")) {
        exceptions.push({
          type: "SURPLUS",
          id: await openExceptionTx(
            tx,
            {
              siteId: batch.siteId,
              type: "SURPLUS",
              unitId: unit.id,
              batchId: batch.id,
              locationId: session.locationId,
              details: { itemId: item[0].id, undeclared: true, ...(box ? { caseCode: box.code, quantity } : {}) },
              opKey: `${input.opKey}:surplus`,
            },
            ctx
          ),
        });
      }
    }
    const unit = first!;
    // A pair or a box left on a cart / receiving zone during a stock-take still has to be put away (a box as one).
    if (box) await ensureCaseTaskTx(tx, box, { batchId: batch.id, firstNewUnitId: unit.id }, ctx);
    else if (session.locationKind === "RECEIVING" || session.locationKind === "CART") {
      await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: batch.siteId, batchId: batch.id, fromLocationId: session.locationId, fromKind: session.locationKind }, ctx);
    }
    const print: PrintOutcome = target.refilled
      ? REFILL_NO_PRINT
      : input.print === false
        ? { status: "NOT_QUEUED", reason: "NO_STATION", message: "Impression non demandée." }
        : await enqueuePrintJobTx(
            tx,
            {
              siteId: batch.siteId,
              stationId: ctx.stationId,
              labelKind: "PAIR",
              objectType: "UNIT",
              objectId: unit.id,
              labelCode: unit.labelCode,
              payload: await buildPairLabelPayload(tx, unit.id),
              opKey: `${input.opKey}:print`,
            },
            ctx
          );
    const counted = await tx.$queryRaw<{ countedUnits: number }[]>(Prisma.sql`SELECT "countedUnits" FROM "WarehouseCountSession" WHERE "id" = ${session.id}`);
    return {
      unit: await getUnitSummary(tx, unit.id),
      print,
      countedInSession: counted[0].countedUnits,
      line,
      exceptions,
      case: await recordPiecesInBoxTx(tx, target, { quantity, unitIds, batchId: batch.id, gesture: "STOCK_TAKE", opKey: input.opKey }, ctx),
    };
  });
}

export type StockTakeScanResult = {
  result: "FOUND_HERE" | "MOVED_HERE" | "ALREADY_COUNTED" | "NOT_COUNTED_EXCEPTION";
  unit: UnitSummary;
  countedInSession: number;
  exceptions: { id: string; type: string }[];
  message: string;
};

/**
 * An already identified pair scanned during the count of a level.
 *
 *  - recorded on this level → counted (and its label verified);
 *  - recorded elsewhere / missing → CONFIRMATION_REQUIRED, then with `confirmMove` an audited
 *    stock-take movement to the level actually observed (A40) — counters are never edited;
 *  - another owner than the batch → CONFIRMATION_REQUIRED, then with `acknowledgeOwner` it is
 *    counted and a discrepancy is opened; the owner is NOT changed by a count (A02);
 *  - sold / out / in transit → not counted, a discrepancy is opened; it does not come back into
 *    stock by being scanned (A09).
 */
export async function stockTakeScanUnit(
  db: WarehouseDb,
  input: { opKey: string; sessionId: string; unitId: string; confirmMove?: boolean; acknowledgeOwner?: boolean },
  ctx: ActorContext
): Promise<OperationResult<StockTakeScanResult>> {
  return runOperation(db, { opKey: input.opKey, kind: "STOCK_TAKE_SCAN", request: input, ctx }, async (tx) => {
    const session = await requireOpenSessionTx(tx, input.sessionId, ctx);
    const batch = await requireOpenBatchTx(tx, session.batchId, "STOCK_TAKE");
    const unit = await lockUnitTx(tx, input.unitId);
    const counted = async () =>
      (await tx.$queryRaw<{ countedUnits: number }[]>(Prisma.sql`SELECT "countedUnits" FROM "WarehouseCountSession" WHERE "id" = ${session.id}`))[0].countedUnits;
    const exceptions: { id: string; type: string }[] = [];

    const already = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseCountScan" WHERE "sessionId" = ${session.id} AND "unitId" = ${unit.id}`);
    if (already[0]) {
      return {
        result: "ALREADY_COUNTED" as const,
        unit: await getUnitSummary(tx, unit.id),
        countedInSession: await counted(),
        exceptions,
        message: "Déjà comptée dans cette session : aucun changement. Si c'est une AUTRE boîte qui porte la même étiquette, signaler « Étiquette en double ».",
      };
    }

    if (unit.presence === "OUT" || unit.presence === "IN_TRANSIT" || unit.presence === "THIRD_PARTY") {
      const id = await openExceptionTx(
        tx,
        {
          siteId: batch.siteId,
          type: "WRONG_LOCATION",
          unitId: unit.id,
          batchId: batch.id,
          locationId: session.locationId,
          rawCode: unit.labelCode,
          details: { presence: unit.presence, outReason: unit.outReason, instruction: "Vérifier le retour ou l'état de sortie avant toute remise en stock." },
          opKey: `${input.opKey}:exc`,
        },
        ctx
      );
      exceptions.push({ id, type: "WRONG_LOCATION" });
      return {
        result: "NOT_COUNTED_EXCEPTION" as const,
        unit: await getUnitSummary(tx, unit.id),
        countedInSession: await counted(),
        exceptions,
        message:
          unit.presence === "OUT"
            ? "Cette paire est sortie du stock. Elle n'est pas recomptée : un écart est ouvert pour vérifier le retour."
            : "Cette paire est en transit ou chez un tiers. Elle n'est pas recomptée : un écart est ouvert.",
      };
    }
    if (unit.currentSiteId && unit.currentSiteId !== session.siteId) {
      throw conflict("SITE_MISMATCH", "Cette paire est enregistrée sur un autre site : passer par un transfert entre sites.");
    }

    const ownerDiffers = unit.ownerKind !== batch.ownerKind || unit.ownerPartnerId !== batch.ownerPartnerId;
    if (ownerDiffers && !input.acknowledgeOwner) {
      throw conflict("CONFIRMATION_REQUIRED", "Cette paire appartient à un autre propriétaire que le lot en cours. La compter quand même ouvre un écart ; le propriétaire ne change pas.", {
        confirm: "acknowledgeOwner",
        unitOwnerKind: unit.ownerKind,
      });
    }
    const here = unit.presence === "PRESENT" && unit.currentLocationId === session.locationId;
    // A28: the same QR already counted on ANOTHER level during this stock-take — either the box was
    // moved meanwhile, or two boxes carry the same label.
    const countedElsewhere = here
      ? []
      : await tx.$queryRaw<{ code: string }[]>(Prisma.sql`
          SELECT l."code" FROM "WarehouseCountScan" c JOIN "WarehouseLocation" l ON l."id" = c."locationId"
          WHERE c."batchId" = ${batch.id} AND c."unitId" = ${unit.id} AND c."locationId" <> ${session.locationId}
          ORDER BY c."createdAt" DESC LIMIT 1`);
    if (!here && !input.confirmMove) {
      const from = unit.currentLocationId
        ? (await tx.$queryRaw<{ code: string }[]>(Prisma.sql`SELECT "code" FROM "WarehouseLocation" WHERE "id" = ${unit.currentLocationId}`))[0]?.code
        : null;
      const base = from
        ? `Cette paire est enregistrée en ${from}. Confirmer qu'elle est physiquement en ${session.locationCode} pour corriger son adresse.`
        : `Cette paire était déclarée introuvable. Confirmer qu'elle est physiquement en ${session.locationCode}.`;
      throw conflict(
        "CONFIRMATION_REQUIRED",
        countedElsewhere[0]
          ? `${base} Elle a déjà été comptée en ${countedElsewhere[0].code} pendant cette reprise : si deux boîtes portent cette étiquette, ne pas confirmer et signaler « Étiquette en double ».`
          : base,
        { confirm: "confirmMove", recordedLocationCode: from, countedElsewhereCode: countedElsewhere[0]?.code ?? null }
      );
    }

    // A piece scanned in its box stands for the box: the whole box is counted (or moved here) with this one scan.
    const box = await lockCaseOfPieceTx(tx, unit);
    if (here) {
      await recordCountScanTx(tx, session, unit.id, "FOUND_HERE");
      if (!unit.labelVerifiedAt) {
        await applyUnitChangeTx(tx, unit, { labelVerifiedAt: new Date() }, { type: "LABEL_VERIFIED", batchId: batch.id }, ctx, input.opKey);
      }
    } else {
      await releaseActiveTaskTx(tx, unit.id, "STOCK_TAKE_MOVE");
      if (box) {
        await moveCaseTx(
          tx,
          box,
          { id: session.locationId, siteId: session.siteId },
          { force: true, movement: { type: "STOCK_TAKE", batchId: batch.id, reason: "Constat de reprise : adresse réelle (boîte)", changes: { previousPresence: unit.presence } } },
          ctx,
          input.opKey
        );
      } else {
        await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: session.locationId, force: true, unitId: unit.id });
        await applyUnitChangeTx(
          tx,
          unit,
          { presence: "PRESENT", currentLocationId: session.locationId, currentSiteId: session.siteId, labelVerifiedAt: unit.labelVerifiedAt ?? new Date() },
          { type: "STOCK_TAKE", batchId: batch.id, reason: "Constat de reprise : adresse réelle", changes: { previousPresence: unit.presence } },
          ctx,
          input.opKey
        );
      }
      if (unit.presence === "MISSING") await resolveNotFoundTx(tx, unit.id, "Retrouvée au comptage", null);
      await recordCountScanTx(tx, session, unit.id, "MOVED_HERE");
      if (countedElsewhere[0]) {
        exceptions.push({
          type: "DUPLICATE_SCAN",
          id: await openExceptionTx(
            tx,
            { siteId: batch.siteId, type: "DUPLICATE_SCAN", unitId: unit.id, batchId: batch.id, locationId: session.locationId, rawCode: unit.labelCode, details: { alreadyCountedAt: countedElsewhere[0].code, movedTo: session.locationCode }, opKey: `${input.opKey}:dupscan` },
            ctx
          ),
        });
      }
      // Same rule: the scan is the address. Passing the written capacity does not open an exception.
    }
    // The other pieces in the box are counted with it (moved with it above when the box was elsewhere).
    let boxCounted = 0;
    for (const sib of box ? await lockCasePiecesTx(tx, box) : []) {
      if (sib.id === unit.id) continue;
      if (!(await recordCountScanTx(tx, session, sib.id, here ? "FOUND_HERE" : "MOVED_HERE"))) continue;
      if (sib.originBatchId !== batch.id && !ownerDiffers) await takeDeclaredLineTx(tx, batch.id, sib.itemId);
      boxCounted += 1;
    }
    if (unit.originBatchId !== batch.id && !ownerDiffers) {
      const firstInBatch = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseCountScan" WHERE "batchId" = ${batch.id} AND "unitId" = ${unit.id}`);
      if (firstInBatch[0].n === 1) await takeDeclaredLineTx(tx, batch.id, unit.itemId);
    }
    if (ownerDiffers) {
      exceptions.push({
        type: "OWNER_SUSPECT",
        id: await openExceptionTx(
          tx,
          { siteId: batch.siteId, type: "OWNER_SUSPECT", unitId: unit.id, batchId: batch.id, locationId: session.locationId, details: { batchOwnerKind: batch.ownerKind, unitOwnerKind: unit.ownerKind }, opKey: `${input.opKey}:owner` },
          ctx
        ),
      });
    }
    return {
      result: here ? ("FOUND_HERE" as const) : ("MOVED_HERE" as const),
      unit: await getUnitSummary(tx, unit.id),
      countedInSession: await counted(),
      exceptions,
      message:
        (here ? "Comptée à sa place." : `Adresse corrigée : ${session.locationCode}.`) +
        (boxCounted ? ` Boîte : ${boxCounted + 1} pièces comptées d'un coup.` : ""),
    };
  });
}

export type CloseSessionResult = {
  sessionId: string;
  locationCode: string;
  round: number;
  counted: number;
  created: number;
  foundHere: number;
  movedHere: number;
  /** Pairs the system places here that were not scanned: to recount or to declare missing explicitly. */
  notScanned: { unitId: string; labelCode: string }[];
  /** Movements made on this level by other gestures while it was being counted (A03). */
  movementsDuringCount: number;
  exceptionId: string | null;
  /** Pair labels created during this count and sent to the printer together, in scan order. */
  labelsQueued: number;
  /** Created pairs whose label could not be queued (no station or no printer). */
  labelsSkipped: number;
};

/**
 * Close the count of a level. A pair already counted on this level and still there is not a mismatch:
 * reopening the level to add one pair does not ask for the others to be scanned again.
 * A pair that is here and was never counted on this level stays listed (nothing is removed).
 */
export async function closeCountSession(db: WarehouseDb, input: { sessionId: string }, ctx: ActorContext): Promise<CloseSessionResult> {
  assertWritesEnabled();
  return withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT cs."id", cs."batchId", cs."locationId", cs."round", cs."status", cs."openedAt", l."code" AS "locationCode", l."siteId", l."kind" AS "locationKind"
      FROM "WarehouseCountSession" cs JOIN "WarehouseLocation" l ON l."id" = cs."locationId"
      WHERE cs."id" = ${input.sessionId} FOR UPDATE OF cs`);
    const s = rows[0];
    if (!s) throw notFound("Session de comptage");
    const byResult = await tx.$queryRaw<{ result: string; n: number }[]>(Prisma.sql`
      SELECT "result", count(*)::int AS n FROM "WarehouseCountScan" WHERE "sessionId" = ${s.id} GROUP BY "result"`);
    const n = (r: string) => byResult.find((b) => b.result === r)?.n ?? 0;
    const notScanned = await tx.$queryRaw<{ unitId: string; labelCode: string }[]>(Prisma.sql`
      SELECT u."id" AS "unitId", u."labelCode" FROM "WarehouseUnit" u
      WHERE u."currentLocationId" = ${s.locationId} AND u."presence" = 'PRESENT'
        AND NOT EXISTS (SELECT 1 FROM "WarehouseCountScan" c WHERE c."sessionId" = ${s.id} AND c."unitId" = u."id")
        AND NOT EXISTS (
          SELECT 1 FROM "WarehouseCountScan" prev
          JOIN "WarehouseCountSession" ps ON ps."id" = prev."sessionId"
          WHERE prev."unitId" = u."id" AND ps."locationId" = ${s.locationId} AND ps."status" = 'CLOSED' AND ps."id" <> ${s.id})
      ORDER BY u."receivedAt" LIMIT 1000`);
    const during = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseMovement" m
      WHERE m."createdAt" >= ${s.openedAt} AND (m."fromLocationId" = ${s.locationId} OR m."toLocationId" = ${s.locationId})
        AND m."batchId" IS DISTINCT FROM ${s.batchId} AND m."type" NOT IN ('LABEL_PRINT', 'LABEL_REPRINT', 'LABEL_VERIFIED')`);
    let exceptionId: string | null = null;
    let labelsQueued = 0;
    let labelsSkipped = 0;
    if (s.status === "OPEN") {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseCountSession" SET "status" = 'CLOSED', "closedAt" = now() WHERE "id" = ${s.id}`);
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseBatch" SET "activeLocationId" = NULL, "updatedAt" = now() WHERE "id" = ${s.batchId} AND "activeLocationId" = ${s.locationId}`);
      // Closing a count says nothing about room (rule of 2026-12-24): the level is not marked full and its
      // capacity is not set to what was counted. « Pas de place ici » / « Plein » do that when the shelf is full.
      const scanned = await tx.$queryRaw<{ id: string; labelCode: string; createdAt: Date; caseId: string | null }[]>(Prisma.sql`
        SELECT u."id", u."labelCode", c."createdAt", u."caseId"
        FROM "WarehouseCountScan" c
        JOIN "WarehouseUnit" u ON u."id" = c."unitId"
        WHERE c."sessionId" = ${s.id} AND c."result" = 'CREATED'
          AND u."presence" <> 'OUT' AND u."labelPrintCount" = 0
          AND NOT EXISTS (
            SELECT 1 FROM "WarehousePrintJob" j
            WHERE j."objectType" = 'UNIT' AND j."objectId" = u."id" AND j."labelKind" = 'PAIR'
              AND j."status" IN ('QUEUED', 'CLAIMED', 'SENT', 'UNCERTAIN', 'CONFIRMED'))
          AND NOT EXISTS (
            SELECT 1 FROM "WarehousePrintJob" j JOIN "WarehouseUnit" o ON o."id" = j."objectId"
            WHERE u."caseId" IS NOT NULL AND o."caseId" = u."caseId" AND j."objectType" = 'UNIT' AND j."labelKind" = 'PAIR'
              AND j."status" IN ('QUEUED', 'CLAIMED', 'SENT', 'UNCERTAIN', 'CONFIRMED'))
        ORDER BY c."createdAt", c."id"`);
      // A box of pieces has one label: its first piece carries the print job.
      const boxes = new Set<string>();
      const toPrint = scanned.filter((u) => {
        if (!u.caseId) return true;
        if (boxes.has(u.caseId)) return false;
        boxes.add(u.caseId);
        return true;
      });
      for (let i = 0; i < toPrint.length; i += 1) {
        const u = toPrint[i];
        const outcome = await enqueuePrintJobTx(
          tx,
          {
            siteId: s.siteId,
            stationId: ctx.stationId,
            labelKind: "PAIR",
            objectType: "UNIT",
            objectId: u.id,
            labelCode: u.labelCode,
            payload: await buildPairLabelPayload(tx, u.id),
            opKey: `count-close:${s.id}:print:${u.id}`,
          },
          ctx
        );
        if (outcome.status !== "QUEUED") {
          labelsSkipped += 1;
          continue;
        }
        // Same transaction shares one clock. Shift each job by a millisecond so the spooler keeps the scan order.
        const at = new Date(new Date(u.createdAt).getTime() + i);
        await tx.$executeRaw(Prisma.sql`UPDATE "WarehousePrintJob" SET "createdAt" = ${at} WHERE "id" = ${outcome.jobId}`);
        labelsQueued += 1;
      }
      if (notScanned.length > 0) {
        exceptionId = await openExceptionTx(
          tx,
          {
            siteId: s.siteId,
            type: "COUNT_MISMATCH",
            batchId: s.batchId,
            locationId: s.locationId,
            details: { round: s.round, notScanned: notScanned.slice(0, 200), movementsDuringCount: during[0].n },
            opKey: `count-close:${s.id}`,
          },
          ctx
        );
      }
    }
    return {
      sessionId: s.id,
      locationCode: s.locationCode,
      round: s.round,
      counted: n("CREATED") + n("FOUND_HERE") + n("MOVED_HERE"),
      created: n("CREATED"),
      foundHere: n("FOUND_HERE"),
      movedHere: n("MOVED_HERE"),
      notScanned,
      movementsDuringCount: during[0].n,
      exceptionId,
      labelsQueued,
      labelsSkipped,
    };
  });
}

// ───────────────────────────── Batch detail & close ─────────────────────────────

export type BatchDetail = {
  batch: BatchRow;
  lines: BatchLineRow[];
  totals: {
    expected: number | null;
    identified: number;
    atTemporary: number;
    shelved: number;
    quarantine: number;
    missing: number;
    labelsVerified: number;
    openExceptions: number;
  };
  /** How the work went (C49): measured from the pairs' own timestamps, nothing is estimated. */
  pace: BatchPace;
  /** Stock-take: counted levels (latest round per level) and the level in progress. */
  sessions: { id: string; locationId: string; locationCode: string; locationShortCode: string; round: number; status: string; countedUnits: number; openedAt: string; closedAt: string | null }[];
  openSession: { id: string; locationCode: string; locationShortCode: string; countedUnits: number } | null;
  /** Every pair created in this batch, including ones already taken out. */
  pairs: BatchPairRow[];
};

export type BatchPairRow = {
  id: string;
  shortRef: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  presence: string;
  outReason: string | null;
  locationShortCode: string | null;
  /** The scan was cancelled. It no longer counts in the batch. */
  voided: boolean;
};

export type BatchPace = {
  pairs: number;
  firstPairAt: string | null;
  lastPairAt: string | null;
  /** Wall-clock minutes between the first and the last pair. */
  elapsedMinutes: number;
  /** Minutes actually spent scanning: gaps longer than 5 min between two pairs (pause, lunch, night) are left out. */
  activeMinutes: number;
  pairsPerActiveHour: number | null;
  reprints: number;
  levelsCounted: number;
  recounts: number;
  exceptionsByType: Record<string, number>;
};

export async function getBatchPace(conn: WarehouseConn, batchId: string): Promise<BatchPace> {
  const [t, reprints, sessions, exc] = await Promise.all([
    conn.$queryRaw<{ n: number; first: Date | null; last: Date | null; active: number }[]>(Prisma.sql`
      WITH g AS (
        SELECT "receivedAt" AS at, EXTRACT(EPOCH FROM ("receivedAt" - lag("receivedAt") OVER (ORDER BY "receivedAt"))) AS gap
        FROM "WarehouseUnit" WHERE "originBatchId" = ${batchId})
      SELECT count(*)::int AS n, min(at) AS first, max(at) AS last, COALESCE(sum(gap) FILTER (WHERE gap <= 300), 0)::float8 AS active FROM g`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseMovement" m JOIN "WarehouseUnit" u ON u."id" = m."unitId"
      WHERE u."originBatchId" = ${batchId} AND m."type" = 'LABEL_REPRINT'`),
    conn.$queryRaw<{ levels: number; recounts: number }[]>(Prisma.sql`
      SELECT count(DISTINCT "locationId")::int AS levels, count(*) FILTER (WHERE "round" > 1)::int AS recounts
      FROM "WarehouseCountSession" WHERE "batchId" = ${batchId}`),
    conn.$queryRaw<{ type: string; n: number }[]>(Prisma.sql`
      SELECT "type", count(*)::int AS n FROM "WarehouseException" WHERE "batchId" = ${batchId} GROUP BY "type"`),
  ]);
  const first = t[0].first ? new Date(t[0].first) : null;
  const last = t[0].last ? new Date(t[0].last) : null;
  const activeMinutes = Math.round((t[0].active / 60) * 10) / 10;
  return {
    pairs: t[0].n,
    firstPairAt: first ? first.toISOString() : null,
    lastPairAt: last ? last.toISOString() : null,
    elapsedMinutes: first && last ? Math.round(((last.getTime() - first.getTime()) / 60000) * 10) / 10 : 0,
    activeMinutes,
    // Meaningful from a handful of pairs and a minute of work; below that the rate is noise.
    pairsPerActiveHour: t[0].n >= 5 && activeMinutes >= 1 ? Math.round(((t[0].n - 1) / activeMinutes) * 60) : null,
    reprints: reprints[0].n,
    levelsCounted: sessions[0].levels,
    recounts: sessions[0].recounts,
    exceptionsByType: Object.fromEntries(exc.map((e) => [e.type, e.n])),
  };
}

export async function getBatchDetail(conn: WarehouseConn, batchId: string): Promise<BatchDetail> {
  const batch = await getBatch(conn, batchId);
  const [lines, totals, sessions, pace, pairRows] = await Promise.all([
    listBatchLines(conn, batchId),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN'))::int AS "identified",
             count(*) FILTER (WHERE u."presence" = 'PRESENT' AND l."kind" IN ('RECEIVING', 'CART'))::int AS "atTemporary",
             count(*) FILTER (WHERE u."presence" = 'PRESENT' AND l."kind" IN ('LEVEL', 'STORAGE'))::int AS "shelved",
             count(*) FILTER (WHERE u."qcState" = 'QUARANTINE')::int AS "quarantine",
             count(*) FILTER (WHERE u."presence" = 'MISSING')::int AS "missing",
             count(*) FILTER (WHERE u."labelVerifiedAt" IS NOT NULL)::int AS "labelsVerified"
      FROM "WarehouseUnit" u LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
      WHERE u."originBatchId" = ${batchId}`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT cs."id", cs."locationId", l."code" AS "locationCode", l."shortCode" AS "locationShortCode", cs."round", cs."status",
             cs."countedUnits", cs."openedAt", cs."closedAt"
      FROM "WarehouseCountSession" cs JOIN "WarehouseLocation" l ON l."id" = cs."locationId"
      WHERE cs."batchId" = ${batchId} ORDER BY cs."openedAt" DESC LIMIT 500`),
    getBatchPace(conn, batchId),
    conn.$queryRaw<{ id: string; itemName: string; itemBrand: string | null; itemSizeLabel: string | null; presence: string; outReason: string | null; locationShortCode: string | null; voided: boolean }[]>(Prisma.sql`
      SELECT u."id", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
             u."presence", u."outReason", l."shortCode" AS "locationShortCode",
             EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN') AS "voided"
      FROM "WarehouseUnit" u
      JOIN "WarehouseItem" i ON i."id" = u."itemId"
      LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
      WHERE u."originBatchId" = ${batchId}
      ORDER BY u."receivedAt" DESC
      LIMIT 500`),
  ]);
  const expected = batch.expectedKnown ? lines.reduce((sum, l) => sum + (l.expectedQty ?? 0), 0) : null;
  const open = sessions.find((s) => s.status === "OPEN") ?? null;
  return {
    batch,
    lines,
    totals: { expected, ...totals[0], openExceptions: batch.openExceptionCount },
    pace,
    sessions: sessions.map((s) => ({ ...s, openedAt: iso(s.openedAt), closedAt: iso(s.closedAt) })),
    openSession: open ? { id: open.id, locationCode: open.locationCode, locationShortCode: open.locationShortCode, countedUnits: open.countedUnits } : null,
    pairs: pairRows.map((p) => ({ ...p, shortRef: unitShortRef(p.id), voided: Boolean(p.voided) })),
  };
}

const VOID_SCAN_REASON = "Scan annulé avant clôture du lot";

/**
 * A box born by mistake: created by this batch and every piece it ever held voided. It gives its place back and
 * leaves service (its code stays in the registry, it resolves to a retired box). A box with any real history stays.
 */
async function retireVoidedCaseTx(tx: WarehouseTx, caseId: string, batchId: string | null, opKey: string, ctx: ActorContext): Promise<void> {
  const box = await lockCaseTx(tx, { id: caseId });
  if (box.status !== "ACTIVE" || !batchId || box.originBatchId !== batchId) return;
  const real = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehouseUnit" u
    WHERE u."caseId" = ${box.id}
      AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'VOID_SCAN')`);
  if (real[0].n > 0) return;
  const from = box.locationId;
  await placeCaseTx(tx, box, null);
  await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseCase" SET "status" = 'RETIRED', "retiredAt" = now(), "updatedAt" = now() WHERE "id" = ${box.id}`);
  await insertCaseEventTx(tx, { caseId: box.id, type: "RETIRE", quantityAfter: 0, fromLocationId: from, reason: "Scans de la boîte annulés", batchId, opKey }, ctx);
}

/**
 * A box scanned twice (one physical pair) is cancelled while its receiving batch is still open or paused.
 * The row stays: the printed QR must keep resolving to this record, now out of stock, and it no longer counts
 * in the batch. Scanning the barcode again creates a new pair. Refused once the batch is closed.
 */
export async function voidReceivedScan(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; reason?: string | null; expectedVersion?: number | null },
  ctx: ActorContext
): Promise<OperationResult<{ unit: UnitSummary; alreadyVoided: boolean }>> {
  const reason = String(input.reason ?? "").trim() || VOID_SCAN_REASON;
  if (reason.length < 3) throw invalid("Motif trop court.");
  const voided = await runOperation(db, { opKey: input.opKey, kind: "VOID_SCAN", request: { unitId: input.unitId, reason }, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    assertExpectedVersion(unit, input.expectedVersion);
    if (!unit.originBatchId) throw conflict("UNIT_STATE_CONFLICT", "Cette paire ne vient d'aucun lot de réception : elle ne s'annule pas comme un scan.");
    const batch = await tx.$queryRaw<{ status: BatchStatus; kind: BatchKind }[]>(Prisma.sql`
      SELECT "status", "kind" FROM "WarehouseBatch" WHERE "id" = ${unit.originBatchId} FOR SHARE`);
    if (!batch[0]) throw notFound("Lot");
    if (batch[0].kind !== "RECEIVING" && batch[0].kind !== "STOCK_TAKE") {
      throw conflict("UNIT_STATE_CONFLICT", "Seul un scan de réception ou de comptage s'annule ainsi.");
    }
    if (batch[0].status !== "OPEN" && batch[0].status !== "PAUSED") {
      throw conflict("BATCH_NOT_OPEN", "Lot déjà clos : le scan ne s'annule plus. Une vraie sortie passe par « Sortie ».");
    }
    const already = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseMovement" WHERE "unitId" = ${unit.id} AND "type" = 'VOID_SCAN' LIMIT 1`);
    if (already[0]) return { unit: await getUnitSummary(tx, unit.id), alreadyVoided: true };
    if (unit.presence === "IN_TRANSIT") {
      throw conflict("UNIT_STATE_CONFLICT", "Paire en transit : la réceptionner ou la déclarer manquante avant d'annuler le scan.");
    }
    if (unit.outReason && unit.outReason !== "OTHER") {
      throw conflict("UNIT_STATE_CONFLICT", "Cette paire a une sortie réelle (vente, retrait, retour) : le scan ne s'annule pas.", { outReason: unit.outReason });
    }
    const active = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseSaleAllocation" WHERE "unitId" = ${unit.id} AND "status" = 'ACTIVE'`);
    if (active[0]) throw conflict("ALREADY_ALLOCATED", "Paire engagée sur une vente : traiter la réservation avant d'annuler le scan.");

    if (unit.presence !== "OUT") {
      await releaseTaskKeepBoxTx(tx, unit, "VOID_SCAN", ctx);
      if (unit.presence === "PRESENT") await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: null, unitId: unit.id, correction: true });
      await applyUnitChangeTx(
        tx,
        unit,
        { presence: "OUT", currentLocationId: null, currentSiteId: unit.currentSiteId, outReason: "OTHER", outAt: new Date(), saleState: "BLOCKED" },
        { type: "VOID_SCAN", reason, batchId: unit.originBatchId, changes: { voidedScan: true } },
        ctx,
        input.opKey
      );
    } else {
      await applyUnitChangeTx(
        tx,
        unit,
        { saleState: "BLOCKED" },
        { type: "VOID_SCAN", reason, batchId: unit.originBatchId, changes: { voidedScan: true, alreadyOut: true } },
        ctx,
        input.opKey
      );
    }
    if (batch[0].kind === "STOCK_TAKE") {
      // The count of the level no longer includes this pair.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseCountSession" cs SET "countedUnits" = GREATEST(cs."countedUnits" - 1, 0)
        WHERE cs."id" IN (SELECT c."sessionId" FROM "WarehouseCountScan" c WHERE c."unitId" = ${unit.id} AND c."result" = 'CREATED')`);
    }
    const line = await tx.$queryRaw<{ originLineId: string | null }[]>(Prisma.sql`SELECT "originLineId" FROM "WarehouseUnit" WHERE "id" = ${unit.id}`);
    if (line[0]?.originLineId) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseBatchLine" SET "receivedQty" = GREATEST("receivedQty" - 1, 0), "updatedAt" = now() WHERE "id" = ${line[0].originLineId}`);
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseException"
      SET "status" = 'DISMISSED', "resolution" = 'Scan annulé', "resolutionReason" = ${reason.slice(0, 2000)},
          "resolvedAt" = now(), "updatedAt" = now()
      WHERE "unitId" = ${unit.id} AND "status" = 'OPEN'`);
    // Its label must not come out afterwards: a label of a cancelled pair on a box is a pair nobody can find.
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehousePrintJob"
      SET "status" = 'CANCELLED', "completedAt" = now(), "lastError" = 'Scan annulé', "updatedAt" = now()
      WHERE "objectType" = 'UNIT' AND "objectId" = ${unit.id} AND "status" IN ('QUEUED', 'FAILED')`);
    if (unit.caseId) await retireVoidedCaseTx(tx, unit.caseId, unit.originBatchId, input.opKey, ctx);
    return { unit: await getUnitSummary(tx, unit.id), alreadyVoided: false };
  });
  // Whoever counted this pair forgets it (receiveHook.ts: its supplier-order receipt is undone). Never throws: the void
  // is committed. Told on a replay too, keyed by the pair: a second time changes nothing.
  await notifyUnitVoided(db, { unitId: String(input.unitId).toLowerCase(), actor: ctx.role ?? null });
  return voided;
}

/**
 * Close a batch. The summary explains every difference: per expected line received vs expected
 * (shortfall needs an explicit reason — A22), surplus boxes, pairs still to put away, open
 * discrepancies ("à vérifier"). Closing never creates, removes or moves a pair.
 */
export async function closeBatch(
  db: WarehouseDb,
  input: { batchId: string; reason?: string | null },
  ctx: ActorContext
): Promise<{ batch: BatchRow; summary: Record<string, unknown> }> {
  assertWritesEnabled();
  const summary = await withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<{ status: BatchStatus; kind: BatchKind; closeSummary: any; siteId: string }[]>(Prisma.sql`
      SELECT "status", "kind", "closeSummary", "siteId" FROM "WarehouseBatch" WHERE "id" = ${input.batchId} FOR UPDATE`);
    const b = rows[0];
    if (!b) throw notFound("Lot");
    if (b.status === "CLOSED") return b.closeSummary as Record<string, unknown>;
    if (b.status === "CANCELLED") throw conflict("BATCH_NOT_OPEN", "Lot annulé.");
    const openSessions = await tx.$queryRaw<{ code: string }[]>(Prisma.sql`
      SELECT l."code" FROM "WarehouseCountSession" cs JOIN "WarehouseLocation" l ON l."id" = cs."locationId"
      WHERE cs."batchId" = ${input.batchId} AND cs."status" = 'OPEN'`);
    if (openSessions.length) {
      throw conflict("SESSION_CONFLICT", `Comptage encore ouvert sur ${openSessions.map((s) => s.code).join(", ")} : le clôturer avant le lot.`);
    }
    const detail = await getBatchDetail(tx, input.batchId);
    const short = detail.lines.filter((l) => l.expectedQty !== null && l.receivedQty < l.expectedQty && l.status === "OPEN");
    const reason = String(input.reason ?? "").trim();
    if (short.length > 0 && reason.length < 3) {
      throw invalid(`${short.length} ligne(s) attendue(s) incomplète(s) : indiquer le motif de clôture (reliquat, manquant, erreur de bordereau).`, {
        shortLines: short.map((l) => ({ lineNo: l.lineNo, expectedQty: l.expectedQty, receivedQty: l.receivedQty })),
      });
    }
    for (const l of short) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseBatchLine" SET "status" = 'CLOSED_SHORT', "closeReason" = ${reason.slice(0, 500)}, "updatedAt" = now() WHERE "id" = ${l.id}`);
      await openExceptionTx(
        tx,
        { siteId: b.siteId, type: "MISSING", batchId: input.batchId, details: { lineNo: l.lineNo, gtin: l.gtin, description: l.description, expectedQty: l.expectedQty, receivedQty: l.receivedQty, reason }, opKey: `batch-close:${l.id}` },
        ctx
      );
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseBatchLine" SET "status" = 'CLOSED', "updatedAt" = now() WHERE "batchId" = ${input.batchId} AND "status" = 'OPEN'`);
    const surplus = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseException" WHERE "batchId" = ${input.batchId} AND "type" = 'SURPLUS'`);
    const openExc = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseException" WHERE "batchId" = ${input.batchId} AND "status" = 'OPEN'`);
    const result = {
      closedAt: new Date().toISOString(),
      kind: b.kind,
      expected: detail.totals.expected,
      identified: detail.totals.identified,
      confirmedOnShelf: detail.totals.shelved,
      stillToPutAway: detail.totals.atTemporary,
      quarantine: detail.totals.quarantine,
      missingPairs: detail.totals.missing,
      shortLines: short.map((l) => ({ lineNo: l.lineNo, gtin: l.gtin, description: l.description, expectedQty: l.expectedQty, receivedQty: l.receivedQty })),
      surplusBoxes: surplus[0].n,
      toVerify: openExc[0].n,
      labelsVerified: detail.totals.labelsVerified,
      levelsCounted: new Set(detail.sessions.map((s) => s.locationId)).size,
      pace: detail.pace,
      reason: reason || null,
    };
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseBatch" SET "status" = 'CLOSED', "closedAt" = now(), "closeSummary" = ${JSON.stringify(result)}::jsonb,
        "activeLocationId" = NULL, "updatedAt" = now()
      WHERE "id" = ${input.batchId}`);
    return result as Record<string, unknown>;
  });
  return { batch: await getBatch(db, input.batchId), summary };
}
