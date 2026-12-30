import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { gtinLookupVariants } from "./codes";
import type { WarehouseConn, WarehouseDb, WarehouseTx } from "./db";
import { conflict, invalid, isUniqueViolation, notFound } from "./errors";
import { runOperation, type OperationResult } from "./operations";
import { bestSellablePair, comparePairs, depositorGaps, frozenSaleTerms, gtinKey, pairPrice, pairSaleBlocker, type PairBlocker } from "./pairChoice";
import type { ActorContext, BoxCondition, LocationKind, UnitCondition } from "./types";
import { applyUnitChangeTx, ensurePutawayTaskTx, lockUnitTx, moveOccupancyTx, releaseTaskKeepBoxTx, type UnitRow } from "./units";

/**
 * Sales seam (lot 2), warehouse side only: which physical pair leaves for which order line, and how a
 * sold pair comes back. One gesture = one action key = one transaction, like every other gesture.
 *
 * Nothing here knows a sales channel or a carrier: the caller (lib/warehouseOrders) names the line with
 * three opaque strings (channel, order reference, line reference) and decides when a line is shipped,
 * cancelled or returned.
 *
 *   reserveUnitForLine   PRESENT pair → reserved for one line (at most one active reservation per pair)
 *   releaseReservation   reservation dropped (order cancelled, wrong pair): the pair stays where it is
 *   shipReservation      reserved pair leaves the stock: OUT / SOLD, reservation SHIPPED
 *   shipUnitForLine      reserve + ship in one gesture (the parcel already left)
 *   returnUnitToStock    a SOLD pair is physically back: PRESENT again, control to redo
 */

export type SaleLine = { channel: string; orderRef: string; lineRef: string };

export type SaleAllocationRow = {
  id: string;
  unitId: string;
  channel: string;
  orderRef: string;
  lineRef: string | null;
  status: "ACTIVE" | "RELEASED" | "SHIPPED";
  terms: Record<string, unknown> | null;
  createdAt: string;
  releasedAt: string | null;
  shippedAt: string | null;
};

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

function normalizeLine(input: { channel: unknown; orderRef: unknown; lineRef?: unknown }): SaleLine {
  const channel = String(input.channel ?? "").trim().toUpperCase();
  const orderRef = String(input.orderRef ?? "").trim();
  const lineRef = String(input.lineRef ?? "").trim();
  if (!/^[A-Z0-9_]{2,32}$/.test(channel)) throw invalid("Canal de vente invalide.");
  if (!orderRef || orderRef.length > 120) throw invalid("Référence de commande requise.");
  if (!lineRef || lineRef.length > 160) throw invalid("Référence de ligne de commande requise.");
  return { channel, orderRef, lineRef };
}

/** The words a person reads for what keeps an accepted-depositor pair from being sold. */
const GAP_WORDS: Partial<Record<PairBlocker, string>> = {
  PARTNER_INACTIVE: "déposant désactivé",
  PARTNER_NO_AGREEMENT: "pas d'accord de dépôt actif",
  PARTNER_NO_PRICE: "pas de prix saisi par le déposant",
};

/** What the depositor side of a pair says: partner active, agreement ACTIVE, price entered. Absent for an own pair. */
export type DepositorFacts = { partnerActive: boolean; agreementActive: boolean; validatedPrice: number | null };

/**
 * Why a pair cannot leave for a sale (blockers), and what the operator must know (warnings).
 *
 * A depositor pair needs no sale authorisation: « stockage seul » no longer keeps it out. It leaves when its
 * partner is active, an agreement is ACTIVE and a price was entered (pairChoice, rule 1); `depositor` carries those
 * facts. `allowStorageOnly`: the channels already sold the pair, the warehouse records the fact; an own pair that
 * was never given the sale right, or a depositor pair that is not sellable, still leaves, the second with a warning.
 */
export function saleReadiness(
  unit: Pick<UnitRow, "presence" | "qcState" | "saleState" | "ownerKind">,
  opts: { allowStorageOnly?: boolean } = {},
  depositor?: DepositorFacts | null
): { blockers: string[]; warnings: string[] } {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (unit.presence !== "PRESENT") {
    blockers.push(
      unit.presence === "OUT" ? "paire déjà sortie du stock" : unit.presence === "MISSING" ? "paire déclarée manquante" : "paire en transit"
    );
  }
  if (unit.qcState === "QUARANTINE") blockers.push("paire en quarantaine");
  else if (unit.qcState !== "PASSED") blockers.push("contrôle non validé");
  if (unit.saleState === "BLOCKED" && unit.presence === "PRESENT") blockers.push("vente bloquée");
  if (unit.ownerKind === "PARTNER") {
    const gaps = depositor ? depositorGaps({ ownerKind: "PARTNER", ...depositor }).map((g) => GAP_WORDS[g] ?? g) : [];
    if (gaps.length) {
      if (!opts.allowStorageOnly) blockers.push(...gaps);
      else warnings.push(`Paire d'un déposant non vendable (${gaps.join(", ")}) : la vente est enregistrée, à régulariser.`);
    }
  } else if (unit.saleState === "STORAGE_ONLY" && !opts.allowStorageOnly) {
    blockers.push("stockage seul");
  }
  return { blockers, warnings };
}

async function activeAllocationTx(tx: WarehouseTx, unitId: string): Promise<SaleAllocationRow | null> {
  const rows = await tx.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "unitId", "channel", "orderRef", "lineRef", "status", "terms", "createdAt", "releasedAt", "shippedAt"
    FROM "WarehouseSaleAllocation" WHERE "unitId" = ${unitId} AND "status" = 'ACTIVE' FOR UPDATE`);
  return rows[0] ? toAllocation(rows[0]) : null;
}

function toAllocation(r: any): SaleAllocationRow {
  return {
    id: r.id,
    unitId: r.unitId,
    channel: r.channel,
    orderRef: r.orderRef,
    lineRef: r.lineRef ?? null,
    status: r.status,
    terms: (r.terms as Record<string, unknown> | null) ?? null,
    createdAt: iso(r.createdAt) as string,
    releasedAt: iso(r.releasedAt),
    shippedAt: iso(r.shippedAt),
  };
}

/**
 * The channel word a depositor reads in "Vente <canal> du <date>" (partnerView.SALE_REASON): the first
 * run of letters of the channel code, capitalised. Never an internal reference.
 */
export function saleChannelLabel(channel: string): string {
  const word = /[A-Z]{3,20}/.exec(String(channel ?? "").toUpperCase())?.[0] ?? "";
  return word ? word[0] + word.slice(1).toLowerCase() : "Canal";
}

/** dd.mm.yyyy in the business time zone. */
function saleDate(value: unknown): string {
  const d = value ? new Date(String(value)) : new Date();
  const date = Number.isNaN(d.getTime()) ? new Date() : d;
  const parts = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}.${get("month")}.${get("year")}`;
}

const sameLine = (a: SaleAllocationRow, line: SaleLine) => a.channel === line.channel && a.orderRef === line.orderRef && (a.lineRef ?? "") === line.lineRef;

/** The depositor side of a pair as the database says it now (partner active, agreement ACTIVE). */
async function depositorFactsTx(tx: WarehouseTx, unit: UnitRow, validatedPrice: number | null): Promise<DepositorFacts | null> {
  if (unit.ownerKind !== "PARTNER") return null;
  const rows = await tx.$queryRaw<{ partnerActive: boolean | null; agreementActive: boolean }[]>(Prisma.sql`
    SELECT p."active" AS "partnerActive",
           EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" a WHERE a."partnerId" = u."ownerPartnerId" AND a."status" = 'ACTIVE') AS "agreementActive"
    FROM "WarehouseUnit" u LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId" WHERE u."id" = ${unit.id}`);
  return { partnerActive: rows[0]?.partnerActive === true, agreementActive: rows[0]?.agreementActive === true, validatedPrice };
}

/** Insert the ACTIVE reservation and its movement. The unit is already locked by the caller. */
async function reserveTx(
  tx: WarehouseTx,
  unit: UnitRow,
  line: SaleLine,
  input: { allowStorageOnly?: boolean; terms?: Record<string, unknown> | null; linePriceChf?: number | null; catalogPriceChf?: number | null },
  ctx: ActorContext,
  opKey: string
): Promise<{ allocationId: string; unit: UnitRow; warnings: string[] }> {
  const price = await tx.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "currency", "publicPrice"::text AS "publicPrice", "sellerNet"::text AS "sellerNet", "fees"::text AS "fees", "agreementId"
    FROM "WarehouseUnitPrice" WHERE "unitId" = ${unit.id} AND "status" = 'VALIDATED'`);
  // The same reading as the candidates and the channel mirror: a validated CHF price above zero.
  const priced = price.find((p) => String(p.currency ?? "CHF").toUpperCase() === "CHF" && Number(p.publicPrice) > 0);
  const validatedPrice = priced ? Number(priced.publicPrice) : null;
  const depositor = await depositorFactsTx(tx, unit, validatedPrice);
  const { blockers, warnings } = saleReadiness(unit, { allowStorageOnly: input.allowStorageOnly }, depositor);
  if (blockers.length) throw conflict("UNIT_STATE_CONFLICT", `Paire non réservable : ${blockers.join(", ")}.`, { blockers });
  const id = randomUUID();
  // Frozen now, for the payouts: what this pair sells for, and what the channel charged for the line when known.
  const terms = frozenSaleTerms({
    pair: { ownerKind: unit.ownerKind, saleState: unit.saleState, validatedPrice, ownerPartnerId: unit.ownerPartnerId },
    priceRow: price[0] ?? null,
    catalogPriceChf: input.catalogPriceChf,
    linePriceChf: input.linePriceChf,
    terms: input.terms,
  });
  try {
    const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO "WarehouseSaleAllocation" ("id", "unitId", "channel", "orderRef", "lineRef", "terms", "opKey")
      SELECT ${id}, ${unit.id}, ${line.channel}, ${line.orderRef}, ${line.lineRef}, ${JSON.stringify(terms)}::jsonb, ${opKey}
      WHERE NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" WHERE "unitId" = ${unit.id} AND "status" = 'ACTIVE')
      RETURNING "id"`);
    if (!inserted[0]) throw conflict("ALREADY_ALLOCATED", "Cette paire est déjà réservée pour une autre ligne de commande.");
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("ALREADY_ALLOCATED", "Cette paire est déjà réservée pour une autre ligne de commande.");
    throw err;
  }
  const next = await applyUnitChangeTx(
    tx,
    unit,
    {},
    { type: "ALLOCATE", changes: { channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, allocationId: id } },
    ctx,
    opKey
  );
  return { allocationId: id, unit: next, warnings };
}

/** The pair leaves the stock for its sale: OUT / SOLD, place freed, reservation SHIPPED. */
async function shipTx(tx: WarehouseTx, unit: UnitRow, allocation: SaleAllocationRow, note: string | null, ctx: ActorContext, opKey: string): Promise<void> {
  if (unit.presence !== "PRESENT") {
    throw conflict("UNIT_NOT_PRESENT", "Paire non présente : la retrouver (ou la déclarer manquante) avant d'enregistrer sa sortie.", { presence: unit.presence });
  }
  await releaseTaskKeepBoxTx(tx, unit, "OUT", ctx);
  await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: null, unitId: unit.id });
  await applyUnitChangeTx(
    tx,
    unit,
    { presence: "OUT", currentLocationId: null, currentSiteId: unit.currentSiteId, outReason: "SOLD", outAt: new Date(), saleState: "BLOCKED" },
    {
      type: "OUT",
      // Standard wording: the only part of an exit a depositor reads (channel and order date).
      reason: `Vente ${saleChannelLabel(allocation.channel)} du ${saleDate(allocation.terms?.orderDate)}`,
      note: note ?? `Commande ${allocation.orderRef}`,
      changes: { outReason: "SOLD", channel: allocation.channel, orderRef: allocation.orderRef, lineRef: allocation.lineRef, allocationId: allocation.id },
    },
    ctx,
    opKey
  );
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehouseSaleAllocation" SET "status" = 'SHIPPED', "shippedAt" = now(), "updatedAt" = now()
    WHERE "id" = ${allocation.id} AND "status" = 'ACTIVE'`);
}

export type ReserveInput = {
  opKey: string;
  unitId: string;
  channel: string;
  orderRef: string;
  lineRef: string;
  /** Record the fact even when the pair is not sellable (own pair never given the sale right, depositor pair without price: see saleReadiness). */
  allowStorageOnly?: boolean;
  terms?: Record<string, unknown> | null;
  /** What the channel charged for the order line (CHF), when the caller knows it: frozen on the reservation for the payouts. */
  linePriceChf?: number | null;
  /** The catalogue price the caller ranked this pair on (an own pair without a validated price): frozen as its price. */
  catalogPriceChf?: number | null;
};

export async function reserveUnitForLine(
  db: WarehouseDb,
  input: ReserveInput,
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; warnings: string[] }>> {
  const line = normalizeLine(input);
  // The catalogue price is read when the gesture is made and may differ on a repeat (the pair is no longer a candidate
  // once reserved): it is frozen with the reservation but is not part of what the action key identifies.
  const { catalogPriceChf: _readNow, ...identified } = input;
  return runOperation(db, { opKey: input.opKey, kind: "SALE_RESERVE", request: identified, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    const active = await activeAllocationTx(tx, unit.id);
    // Scanning the same pair twice for the same line is not an error.
    if (active && sameLine(active, line)) return { allocationId: active.id, unitId: unit.id, warnings: [] };
    const r = await reserveTx(tx, unit, line, input, ctx, input.opKey);
    return { allocationId: r.allocationId, unitId: unit.id, warnings: r.warnings };
  });
}

/**
 * Two pairs nobody can tell apart and that pay the same person the same: the same article (model and size), the same
 * owner, and for a depositor the same validated price. One may leave in the other's place: the operator takes any of
 * the identical pieces on the shelf, not only the one the board happened to name. Our own pairs of one article are
 * always interchangeable; a depositor's pair only with another of HIS pairs at the SAME price (he is paid on the
 * reserved pair, so the swap never changes what he gets).
 */
export async function pairsInterchangeable(conn: WarehouseConn, aId: string, bId: string): Promise<boolean> {
  if (aId === bId) return true;
  const rows = await conn.$queryRaw<{ id: string; itemId: string; ownerKind: string; ownerPartnerId: string | null; price: string | null }[]>(Prisma.sql`
    SELECT u."id", u."itemId", u."ownerKind", u."ownerPartnerId",
           (SELECT max(p."publicPrice")::text FROM "WarehouseUnitPrice" p
            WHERE p."unitId" = u."id" AND p."status" = 'VALIDATED' AND upper(coalesce(p."currency", 'CHF')) = 'CHF') AS "price"
    FROM "WarehouseUnit" u WHERE u."id" IN (${aId}, ${bId})`);
  const a = rows.find((r) => r.id === aId);
  const b = rows.find((r) => r.id === bId);
  if (!a || !b || a.itemId !== b.itemId || a.ownerKind !== b.ownerKind) return false;
  if (a.ownerKind === "OWN") return true;
  if (a.ownerKind !== "PARTNER" || a.ownerPartnerId !== b.ownerPartnerId) return false;
  return a.price !== null && b.price !== null && Number(a.price) === Number(b.price);
}

/**
 * "This pair leaves instead of the reserved one": the line keeps one reservation, now on the pair in hand. One
 * gesture, one transaction: the old pair is released (it stays on its shelf, free again) and the new one reserved,
 * with its own frozen terms. Interchangeability is checked here, inside the transaction.
 */
export async function swapReservationForLine(
  db: WarehouseDb,
  input: ReserveInput & { fromAllocationId: string },
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; releasedAllocationId: string; warnings: string[] }>> {
  const line = normalizeLine(input);
  const { catalogPriceChf: _readNow, ...identified } = input;
  return runOperation(db, { opKey: input.opKey, kind: "SALE_SWAP", request: identified, ctx }, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "unitId", "channel", "orderRef", "lineRef", "status", "terms", "createdAt", "releasedAt", "shippedAt"
      FROM "WarehouseSaleAllocation" WHERE "id" = ${input.fromAllocationId} FOR UPDATE`);
    const from = rows[0] ? toAllocation(rows[0]) : null;
    if (!from || from.status !== "ACTIVE" || !sameLine(from, line)) {
      throw conflict("CONFLICT", "La réservation à remplacer n'est plus active pour cette commande : recharger.");
    }
    if (from.unitId === input.unitId) return { allocationId: from.id, unitId: from.unitId, releasedAllocationId: from.id, warnings: [] };
    if (!(await pairsInterchangeable(tx, from.unitId, input.unitId))) {
      throw conflict("CONFLICT", "Cette paire ne peut pas remplacer la paire réservée : autre article, autre propriétaire ou autre prix.");
    }
    const old = await lockUnitTx(tx, from.unitId);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseSaleAllocation" SET "status" = 'RELEASED', "releasedAt" = now(), "updatedAt" = now() WHERE "id" = ${from.id} AND "status" = 'ACTIVE'`);
    await applyUnitChangeTx(
      tx,
      old,
      {},
      { type: "RELEASE", reason: `Remplacée par une paire identique (${String(input.unitId).slice(0, 8)}) pour ${line.orderRef}`, changes: { allocationId: from.id } },
      ctx,
      input.opKey
    );
    const unit = await lockUnitTx(tx, input.unitId);
    const r = await reserveTx(tx, unit, line, input, ctx, input.opKey);
    return { allocationId: r.allocationId, unitId: unit.id, releasedAllocationId: from.id, warnings: r.warnings };
  });
}

export async function releaseReservation(
  db: WarehouseDb,
  input: { opKey: string; allocationId: string; reason: string },
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; status: string }>> {
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) throw invalid("Motif requis pour libérer une réservation.");
  return runOperation(db, { opKey: input.opKey, kind: "SALE_RELEASE", request: input, ctx }, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; unitId: string; status: string }[]>(Prisma.sql`
      SELECT "id", "unitId", "status" FROM "WarehouseSaleAllocation" WHERE "id" = ${input.allocationId}`);
    if (!rows[0]) throw notFound("Réservation");
    const unit = await lockUnitTx(tx, rows[0].unitId);
    if (rows[0].status === "SHIPPED") {
      throw conflict("UNIT_STATE_CONFLICT", "Cette paire est déjà sortie pour cette vente : enregistrer un retour en stock, pas une libération.");
    }
    const updated = await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseSaleAllocation" SET "status" = 'RELEASED', "releasedAt" = now(), "updatedAt" = now()
      WHERE "id" = ${input.allocationId} AND "status" = 'ACTIVE'`);
    if (updated === 1) {
      await applyUnitChangeTx(tx, unit, {}, { type: "RELEASE", reason, changes: { allocationId: input.allocationId } }, ctx, input.opKey);
    }
    return { allocationId: input.allocationId, unitId: unit.id, status: updated === 1 ? "RELEASED" : rows[0].status };
  });
}

export async function shipReservation(
  db: WarehouseDb,
  input: { opKey: string; allocationId: string; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; status: string }>> {
  return runOperation(db, { opKey: input.opKey, kind: "SALE_SHIP", request: input, ctx }, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "unitId", "channel", "orderRef", "lineRef", "status", "terms", "createdAt", "releasedAt", "shippedAt"
      FROM "WarehouseSaleAllocation" WHERE "id" = ${input.allocationId}`);
    if (!rows[0]) throw notFound("Réservation");
    const unit = await lockUnitTx(tx, rows[0].unitId);
    const allocation = toAllocation(
      (
        await tx.$queryRaw<any[]>(Prisma.sql`
          SELECT "id", "unitId", "channel", "orderRef", "lineRef", "status", "terms", "createdAt", "releasedAt", "shippedAt"
          FROM "WarehouseSaleAllocation" WHERE "id" = ${input.allocationId} FOR UPDATE`)
      )[0]
    );
    if (allocation.status === "SHIPPED") return { allocationId: allocation.id, unitId: unit.id, status: "SHIPPED" };
    if (allocation.status !== "ACTIVE") {
      throw conflict("UNIT_STATE_CONFLICT", "Cette réservation a été libérée : réserver la paire à nouveau avant de la sortir.");
    }
    await shipTx(tx, unit, allocation, input.note?.trim() || null, ctx, input.opKey);
    return { allocationId: allocation.id, unitId: unit.id, status: "SHIPPED" };
  });
}

/** Reserve and ship in one gesture: the parcel already left, the operator names the pair that was in it. */
export async function shipUnitForLine(
  db: WarehouseDb,
  input: ReserveInput & { note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; status: string; warnings: string[] }>> {
  const line = normalizeLine(input);
  return runOperation(db, { opKey: input.opKey, kind: "SALE_SHIP_DIRECT", request: input, ctx }, async (tx) => {
    let unit = await lockUnitTx(tx, input.unitId);
    let active = await activeAllocationTx(tx, unit.id);
    let warnings: string[] = [];
    if (active && !sameLine(active, line)) {
      throw conflict("ALREADY_ALLOCATED", `Cette paire est réservée pour une autre commande (${active.orderRef}).`, { orderRef: active.orderRef });
    }
    if (!active) {
      const r = await reserveTx(tx, unit, line, input, ctx, `${input.opKey}:reserve`);
      unit = r.unit;
      warnings = r.warnings;
      active = await activeAllocationTx(tx, unit.id);
      if (!active) throw conflict("CONFLICT", "Réservation introuvable après sa création : réessayer.");
    }
    await shipTx(tx, unit, active, input.note?.trim() || null, ctx, input.opKey);
    return { allocationId: active.id, unitId: unit.id, status: "SHIPPED", warnings };
  });
}

export type ReturnKind = "CUSTOMER_RETURN" | "SHIPMENT_CANCELLED";

/**
 * A SOLD pair is physically back (customer return, or a parcel that never left). It becomes PRESENT at
 * the given holding location, without the sale right and with its control to redo (or in quarantine).
 * The sale it left for stays in the history; a new sale is a new reservation.
 */
export async function returnUnitToStock(
  db: WarehouseDb,
  input: {
    opKey: string;
    unitId: string;
    locationId: string;
    kind: ReturnKind;
    /** PENDING: to be checked. QUARANTINE: damaged / worn / doubtful, kept apart. PASSED: checked on the spot. */
    qcState?: "PENDING" | "QUARANTINE" | "PASSED";
    condition?: UnitCondition;
    boxCondition?: BoxCondition;
    returnRef?: string | null;
    note?: string | null;
  },
  ctx: ActorContext
): Promise<
  OperationResult<{
    unitId: string;
    locationId: string;
    qcState: string;
    putawayTaskId: string | null;
    /** The sale the pair left for, when known: what customer service needs to decide the refund. */
    sale: { allocationId: string; channel: string; orderRef: string; lineRef: string | null; terms: unknown } | null;
    pair: { labelCode: string; name: string | null; sizeLabel: string | null; gtin: string | null; condition: string; boxCondition: string };
    location: { code: string; kind: string };
  }>
> {
  if (input.kind !== "CUSTOMER_RETURN" && input.kind !== "SHIPMENT_CANCELLED") throw invalid("Type de retour invalide.");
  const qcState = input.qcState ?? "PENDING";
  if (!["PENDING", "QUARANTINE", "PASSED"].includes(qcState)) throw invalid("État de contrôle invalide.");
  const note = input.note?.trim() || null;
  if (qcState === "QUARANTINE" && !note) throw invalid("Décrire le problème pour une mise en quarantaine.");
  return runOperation(db, { opKey: input.opKey, kind: "SALE_RETURN", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    if (unit.presence !== "OUT" || unit.outReason !== "SOLD") {
      throw conflict("UNIT_STATE_CONFLICT", "Seule une paire sortie pour une vente peut revenir par un retour. Pour une autre situation, utiliser la fiche de la paire.", {
        presence: unit.presence,
        outReason: unit.outReason,
      });
    }
    const loc = await tx.$queryRaw<{ id: string; siteId: string; kind: LocationKind; code: string }[]>(Prisma.sql`
      SELECT "id", "siteId", "kind", "code" FROM "WarehouseLocation" WHERE "id" = ${input.locationId}`);
    if (!loc[0]) throw notFound("Emplacement");
    await moveOccupancyTx(tx, { fromId: null, toId: loc[0].id, unitId: unit.id });
    const last = await tx.$queryRaw<{ id: string; channel: string; orderRef: string; lineRef: string | null; terms: unknown }[]>(Prisma.sql`
      SELECT "id", "channel", "orderRef", "lineRef", "terms" FROM "WarehouseSaleAllocation"
      WHERE "unitId" = ${unit.id} AND "status" = 'SHIPPED' ORDER BY "shippedAt" DESC NULLS LAST LIMIT 1`);
    const item = await tx.$queryRaw<{ name: string | null; sizeLabel: string | null; gtin: string | null }[]>(Prisma.sql`
      SELECT "name", "sizeLabel", "gtin" FROM "WarehouseItem" WHERE "id" = ${unit.itemId}`);
    const returnRef = input.returnRef?.trim() || null;
    await applyUnitChangeTx(
      tx,
      unit,
      {
        presence: "PRESENT",
        currentSiteId: loc[0].siteId,
        currentLocationId: loc[0].id,
        outReason: null,
        outAt: null,
        qcState,
        // Checked « ok » at the desk: a pair that was for sale goes straight back on sale (a depositor's pair at its
        // own price, ours at our price or the catalogue's). A doubt blocks it; « to be checked » keeps it in storage.
        saleState: qcState === "QUARANTINE" ? "BLOCKED" : qcState === "PASSED" && unit.saleState === "SALE_AUTHORIZED" ? "SALE_AUTHORIZED" : "STORAGE_ONLY",
        ...(input.condition ? { condition: input.condition } : {}),
        ...(input.boxCondition ? { boxCondition: input.boxCondition } : {}),
        ...(note && qcState === "QUARANTINE" ? { conditionNote: note } : {}),
      },
      {
        type: "CUSTOMER_RETURN",
        reason: input.kind === "CUSTOMER_RETURN" ? "Retour client" : "Expédition annulée",
        note,
        changes: { kind: input.kind, returnRef, allocationId: last[0]?.id ?? null, channel: last[0]?.channel ?? null, orderRef: last[0]?.orderRef ?? null, qcState },
      },
      ctx,
      input.opKey
    );
    if (last[0]) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseSaleAllocation"
        SET "terms" = coalesce("terms", '{}'::jsonb) || ${JSON.stringify({ returnedAt: new Date().toISOString(), returnKind: input.kind, returnRef })}::jsonb, "updatedAt" = now()
        WHERE "id" = ${last[0].id}`);
    }
    let putawayTaskId: string | null = null;
    if (qcState !== "QUARANTINE" && (loc[0].kind === "RECEIVING" || loc[0].kind === "CART")) {
      putawayTaskId = await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: loc[0].siteId, batchId: unit.originBatchId, fromLocationId: loc[0].id, fromKind: loc[0].kind }, ctx);
    }
    return {
      unitId: unit.id,
      locationId: loc[0].id,
      qcState,
      putawayTaskId,
      sale: last[0] ? { allocationId: last[0].id, channel: last[0].channel, orderRef: last[0].orderRef, lineRef: last[0].lineRef ?? null, terms: last[0].terms ?? null } : null,
      pair: { labelCode: unit.labelCode, name: item[0]?.name ?? null, sizeLabel: item[0]?.sizeLabel ?? null, gtin: item[0]?.gtin ?? null, condition: input.condition ?? unit.condition, boxCondition: input.boxCondition ?? unit.boxCondition },
      location: { code: loc[0].code, kind: loc[0].kind },
    };
  });
}

/**
 * "This pair did not leave after all" (wrong pair named, parcel never handed over). A correction, not a
 * return: the pair is PRESENT again where it was (or at the given location), with the sale right it had
 * when it was reserved; the reservation is closed as released, so the right pair can be named.
 */
export async function cancelShipment(
  db: WarehouseDb,
  input: { opKey: string; allocationId: string; reason: string; locationId?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; locationId: string; locationCode: string }>> {
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) throw invalid("Motif requis pour annuler une sortie.");
  return runOperation(db, { opKey: input.opKey, kind: "SALE_SHIP_CANCEL", request: input, ctx }, async (tx) => {
    const found = await tx.$queryRaw<{ unitId: string }[]>(Prisma.sql`SELECT "unitId" FROM "WarehouseSaleAllocation" WHERE "id" = ${input.allocationId}`);
    if (!found[0]) throw notFound("Sortie");
    const unit = await lockUnitTx(tx, found[0].unitId);
    const allocation = toAllocation(
      (
        await tx.$queryRaw<any[]>(Prisma.sql`
          SELECT "id", "unitId", "channel", "orderRef", "lineRef", "status", "terms", "createdAt", "releasedAt", "shippedAt"
          FROM "WarehouseSaleAllocation" WHERE "id" = ${input.allocationId} FOR UPDATE`)
      )[0]
    );
    if (allocation.status !== "SHIPPED" || allocation.terms?.returnedAt || allocation.terms?.shipmentCancelledAt) {
      throw conflict("UNIT_STATE_CONFLICT", "Cette sortie n'est plus annulable (déjà annulée, ou la paire est revenue par un retour).");
    }
    if (unit.presence !== "OUT" || unit.outReason !== "SOLD") {
      throw conflict("UNIT_STATE_CONFLICT", "La paire n'est plus « sortie pour vente » : rien à annuler.", { presence: unit.presence });
    }
    // Where the pair was when it was taken out: the exit movement of this very reservation.
    const exit = await tx.$queryRaw<{ fromLocationId: string | null }[]>(Prisma.sql`
      SELECT "fromLocationId" FROM "WarehouseMovement"
      WHERE "unitId" = ${unit.id} AND "type" = 'OUT' AND "changes"->>'allocationId' = ${allocation.id}
      ORDER BY "seq" DESC LIMIT 1`);
    const locationId = input.locationId?.trim() || exit[0]?.fromLocationId || null;
    if (!locationId) throw invalid("Emplacement requis : scanner l'endroit où la paire se trouve.");
    const loc = await tx.$queryRaw<{ id: string; siteId: string; code: string; status: string; holdsUnits: boolean }[]>(Prisma.sql`
      SELECT "id", "siteId", "code", "status", "holdsUnits" FROM "WarehouseLocation" WHERE "id" = ${locationId}`);
    if (!loc[0]) throw notFound("Emplacement");
    if (loc[0].status === "RETIRED" || !loc[0].holdsUnits) {
      throw conflict("LOCATION_NOT_USABLE", `L'emplacement ${loc[0].code} n'existe plus : scanner l'endroit où la paire se trouve.`, { locationRequired: true });
    }
    // The pair is physically there: the count follows the fact, even on a level that filled up meanwhile.
    await moveOccupancyTx(tx, { fromId: null, toId: loc[0].id, force: true, unitId: unit.id });
    const before = String(allocation.terms?.saleStateAtAllocation ?? "");
    await applyUnitChangeTx(
      tx,
      unit,
      {
        presence: "PRESENT",
        currentSiteId: loc[0].siteId,
        currentLocationId: loc[0].id,
        outReason: null,
        outAt: null,
        saleState: before === "SALE_AUTHORIZED" ? "SALE_AUTHORIZED" : "STORAGE_ONLY",
      },
      { type: "CUSTOMER_RETURN", reason: "Sortie annulée", note: reason, changes: { kind: "SHIPMENT_CANCELLED", allocationId: allocation.id, channel: allocation.channel, orderRef: allocation.orderRef } },
      ctx,
      input.opKey
    );
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseSaleAllocation"
      SET "status" = 'RELEASED', "releasedAt" = now(), "updatedAt" = now(),
          "terms" = coalesce("terms", '{}'::jsonb) || ${JSON.stringify({ shipmentCancelledAt: new Date().toISOString(), shipmentCancelReason: reason })}::jsonb
      WHERE "id" = ${allocation.id}`);
    return { allocationId: allocation.id, unitId: unit.id, locationId: loc[0].id, locationCode: loc[0].code };
  });
}

// ───────────────────────────── Read model ─────────────────────────────

const ALLOCATION_VIEW = Prisma.sql`
  SELECT x."id", x."unitId", x."channel", x."orderRef", x."lineRef", x."status", x."terms", x."createdAt", x."releasedAt", x."shippedAt",
         i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel", i."gtin" AS "itemGtin", i."imageUrl" AS "itemImageUrl",
         u."ownerKind", p."name" AS "ownerName", u."presence", u."outReason", l."code" AS "locationCode", l."shortCode" AS "locationShortCode",
         l."walkSequence" AS "locationWalkSequence",
         (SELECT c."code" FROM "WarehouseCase" c WHERE c."id" = u."caseId") AS "caseCode"
  FROM "WarehouseSaleAllocation" x
  JOIN "WarehouseUnit" u ON u."id" = x."unitId"
  JOIN "WarehouseItem" i ON i."id" = u."itemId"
  LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
  LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"`;

/** Where a pair coming back can be put down: returns and quarantine zones first, then reception. */
export async function listReturnLocations(conn: WarehouseConn, siteId?: string | null): Promise<{ id: string; siteId: string; siteCode: string; code: string; kind: string }[]> {
  return conn.$queryRaw<{ id: string; siteId: string; siteCode: string; code: string; kind: string }[]>(Prisma.sql`
    SELECT l."id", l."siteId", s."code" AS "siteCode", l."code", l."kind"
    FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE l."kind" IN ('RETURNS', 'QUARANTINE', 'RECEIVING') AND l."status" = 'ACTIVE' AND l."holdsUnits" = true AND s."status" = 'ACTIVE'
      AND (${siteId ?? null}::text IS NULL OR l."siteId" = ${siteId ?? null})
    ORDER BY s."code", CASE l."kind" WHEN 'RETURNS' THEN 0 WHEN 'QUARANTINE' THEN 1 ELSE 2 END, l."code"`);
}

/** The sale side of one pair: its reservation in progress, and the last sale it left for. */
/** Action keys of the automatic pass (autoReserve.ts): what it reserves or gives back is not a person's gesture. */
export const AUTO_RESERVE_PREFIX = "auto-reserve:";

/** A person handled the pair since it was reserved: scanned it for the parcel, or moved it. */
export async function reservationTouched(conn: WarehouseConn, a: { id: string; unitId: string; createdAt: string | Date }): Promise<boolean> {
  const rows = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT (
      (SELECT count(*) FROM "WarehouseOperation" o
        WHERE o."kind" LIKE 'SALE_%' AND o."result"->>'allocationId' = ${a.id}
          AND o."opKey" NOT LIKE ${`${AUTO_RESERVE_PREFIX}%`} AND o."opKey" NOT LIKE 'settle%')
      + (SELECT count(*) FROM "WarehouseMovement" m
        WHERE m."unitId" = ${a.unitId} AND m."createdAt" > ${new Date(a.createdAt)}
          AND m."type" NOT IN ('ALLOCATE', 'LABEL_PRINT', 'LABEL_REPRINT', 'LABEL_VERIFIED'))
    )::int AS n`);
  return (rows[0]?.n ?? 0) > 0;
}

export async function getUnitSaleContext(conn: WarehouseConn, unitId: string): Promise<{ active: SaleAllocationView | null; lastSale: SaleAllocationView | null }> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    ${ALLOCATION_VIEW}
    WHERE x."unitId" = ${unitId} AND x."status" IN ('ACTIVE', 'SHIPPED')
    ORDER BY x."createdAt" DESC`);
  const views = rows.map(toAllocationView);
  return {
    active: views.find((v) => v.status === "ACTIVE") ?? null,
    lastSale: views.find((v) => v.status === "SHIPPED") ?? null,
  };
}

/**
 * The catalogue price (CHF) our own pairs without a validated price sell at: the final price the channel feed
 * publishes for the barcode. It lives in the application's tables, not in the warehouse's, so the application hands a
 * reader in (see app/api/warehouse/[...path]/route.ts) and this module reads nothing else. The reader is given the
 * barcodes of a whole batch at once (one indexed query, no per-pair call) and answers a map keyed by gtinKey; a
 * barcode it cannot price is simply absent (the pair then sells after every priced pair). Without a reader no
 * catalogue price is known.
 */
export type CatalogPriceSource = (gtins: string[]) => Promise<Map<string, number>>;

let catalogPriceSource: CatalogPriceSource | null = null;
export function setCatalogPriceSource(next: CatalogPriceSource | null): void {
  catalogPriceSource = next;
}

/**
 * Catalogue prices of these barcodes, one batch. `strict`: a failing reader throws (the reservation gesture must not
 * pick a pair on a guess); otherwise it answers « unknown » for all (a list or a screen still shows).
 */
export async function readCatalogPrices(gtins: string[], strict: boolean): Promise<Map<string, number>> {
  if (!catalogPriceSource || gtins.length === 0) return new Map();
  try {
    return await catalogPriceSource(gtins);
  } catch (err) {
    if (strict) throw conflict("UNIT_STATE_CONFLICT", "Prix catalogue illisible : impossible de savoir quelle paire est la moins chère, réessayer dans un instant.");
    return new Map();
  }
}

export type SaleCandidate = {
  unitId: string;
  shortRef: string;
  labelCode: string;
  /** The GTIN (as asked) this pair answers to. */
  gtin: string;
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  ownerKind: string;
  ownerName: string | null;
  /** The depositor's 3-letter key (NER, MLO…) of a partner pair; null for our own. */
  ownerPartnerKey?: string | null;
  /** Always PRESENT here: the list only holds pairs on site. */
  presence: string;
  qcState: string;
  saleState: string;
  siteCode: string | null;
  locationId: string | null;
  locationCode: string | null;
  locationShortCode: string | null;
  locationKind: string | null;
  /** Place of the location on the walk through the racks. */
  locationWalkSequence?: number | null;
  /** The box of identical pieces this piece belongs to (« Boîtes »); null for a pair with its own label. */
  caseCode?: string | null;
  receivedAt: string;
  /** Depositor side (pairChoice): partner active, agreement ACTIVE, validated CHF price (the pair's own or the depositor's). */
  partnerActive: boolean;
  agreementActive: boolean;
  validatedPrice: number | null;
  /** The catalogue price of this pair's barcode, read for an own pair without a validated price only; null = unknown. */
  catalogPriceChf: number | null;
  /** What the pair sells for: the validated price, else (own pair) the catalogue price; null when neither is known. */
  priceChf: number | null;
  priceSource: "VALIDATED" | "CATALOG";
  /** The pair may be sold (pairChoice rule 1), whatever `allowStorageOnly` lets the operator record. */
  sellable: boolean;
  blockers: string[];
  warnings: string[];
};

/**
 * The order the pairs of one barcode are handed out in (pairChoice): the sellable ones first, cheapest first; tie:
 * our own pair, then the earliest received. A pair that cannot be sold comes after, oldest first. Pure; the shipping
 * board takes the first free pair of this order for the next unit, so it is the pair the channel mirror prices.
 */
export function orderSaleCandidates<T extends SaleCandidate>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => Number(b.sellable) - Number(a.sellable) || comparePairs(a, b));
}

/** The pair that sells next for this barcode, or null: the same choice the channel mirror publishes the price of. */
export function bestSaleCandidate<T extends SaleCandidate>(gtin: string | null | undefined, candidates: T[]): T | null {
  return bestSellablePair(gtin, candidates);
}

/**
 * Pairs physically present that answer to these GTINs and hold no active reservation, in the order they sell:
 * cheapest sellable pair first (own or depositor; tie: our own pair, then the earliest received), the pairs that
 * cannot be sold last (orderSaleCandidates). A depositor pair is sellable without any per-pair authorisation when
 * its partner is active, an agreement is ACTIVE and a price was entered.
 */
export async function listSaleCandidates(
  conn: WarehouseConn,
  gtins: string[],
  opts: { allowStorageOnly?: boolean; strictCatalog?: boolean } = {}
): Promise<SaleCandidate[]> {
  const asked = new Map<string, string>();
  for (const g of gtins) {
    const raw = String(g ?? "").trim();
    if (!raw) continue;
    for (const v of gtinLookupVariants(raw)) if (!asked.has(v)) asked.set(v, raw);
  }
  if (asked.size === 0) return [];
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT u."id" AS "unitId", u."labelCode", a."value" AS "aliasGtin", u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand",
           i."sizeLabel" AS "itemSizeLabel", i."imageUrl" AS "itemImageUrl", u."ownerKind", p."name" AS "ownerName", p."key" AS "ownerPartnerKey",
           u."presence", u."qcState", u."saleState", s."code" AS "siteCode", u."currentLocationId" AS "locationId",
           l."code" AS "locationCode", l."shortCode" AS "locationShortCode", l."kind" AS "locationKind",
           l."walkSequence" AS "locationWalkSequence", u."receivedAt",
           (SELECT c."code" FROM "WarehouseCase" c WHERE c."id" = u."caseId") AS "caseCode",
           p."active" AS "partnerActive",
           EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" ag WHERE ag."partnerId" = u."ownerPartnerId" AND ag."status" = 'ACTIVE') AS "agreementActive",
           (SELECT min(pr."publicPrice")::float8 FROM "WarehouseUnitPrice" pr
             WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED'
               AND pr."publicPrice" > 0 AND pr."currency" = 'CHF') AS "validatedPrice"
    FROM "WarehouseItemAlias" a
    JOIN "WarehouseItem" i ON i."id" = a."itemId" AND i."status" <> 'MERGED'
    JOIN "WarehouseUnit" u ON u."itemId" = i."id" AND u."presence" = 'PRESENT'
    LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
    LEFT JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
    LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    WHERE a."namespace" = 'GTIN' AND a."value" IN (${Prisma.join([...asked.keys()])})
      AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE')
    ORDER BY u."receivedAt", u."id"`);
  const seen = new Set<string>();
  const unique = rows.filter((r) => (seen.has(r.unitId) ? false : (seen.add(r.unitId), true)));
  // The catalogue price matters to our own pairs that have no validated price: ONE read for the whole batch.
  const unpriced = unique.filter((r) => r.ownerKind === "OWN" && !(Number(r.validatedPrice) > 0));
  // Strict only when a depositor's pair competes: our own pairs of one barcode share one catalogue price, so among
  // them the choice never depends on it, and a failed read must not stop the packing station.
  const catalog = await readCatalogPrices(
    [...new Set(unpriced.map((r) => (asked.get(r.aliasGtin) ?? r.aliasGtin) as string))],
    opts.strictCatalog === true && unique.some((r) => r.ownerKind === "PARTNER")
  );
  const out: SaleCandidate[] = [];
  for (const r of unique) {
    const validatedPrice = r.validatedPrice == null ? null : Number(r.validatedPrice);
    const depositor: DepositorFacts = { partnerActive: r.partnerActive === true, agreementActive: r.agreementActive === true, validatedPrice };
    const { blockers, warnings } = saleReadiness(r, opts, depositor);
    const gtin = (asked.get(r.aliasGtin) ?? r.aliasGtin) as string;
    const catalogPriceChf = r.ownerKind === "OWN" && validatedPrice == null ? (catalog.get(gtinKey(gtin)) ?? null) : null;
    const price = pairPrice({ validatedPrice, catalogPriceChf });
    out.push({
      unitId: r.unitId,
      shortRef: String(r.unitId).slice(0, 8),
      labelCode: r.labelCode,
      gtin,
      itemId: r.itemId,
      itemName: r.itemName,
      itemBrand: r.itemBrand,
      itemSizeLabel: r.itemSizeLabel,
      itemImageUrl: r.itemImageUrl,
      ownerKind: r.ownerKind,
      ownerName: r.ownerName,
      ownerPartnerKey: r.ownerPartnerKey ?? null,
      presence: r.presence,
      qcState: r.qcState,
      saleState: r.saleState,
      siteCode: r.siteCode,
      locationId: r.locationId,
      locationCode: r.locationCode,
      locationShortCode: r.locationShortCode,
      locationKind: r.locationKind,
      locationWalkSequence: r.locationWalkSequence === null || r.locationWalkSequence === undefined ? null : Number(r.locationWalkSequence),
      caseCode: r.caseCode ?? null,
      receivedAt: iso(r.receivedAt) as string,
      partnerActive: depositor.partnerActive,
      agreementActive: depositor.agreementActive,
      validatedPrice,
      catalogPriceChf,
      priceChf: price.priceChf,
      priceSource: price.source,
      sellable: pairSaleBlocker({ ...depositor, unitId: r.unitId, gtin, ownerKind: r.ownerKind, presence: r.presence, qcState: r.qcState, saleState: r.saleState, receivedAt: r.receivedAt }) === null,
      blockers,
      warnings,
    });
  }
  return orderSaleCandidates(out);
}

export type SaleAllocationView = SaleAllocationRow & {
  shortRef: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemGtin: string | null;
  itemImageUrl: string | null;
  ownerKind: string;
  ownerName: string | null;
  presence: string;
  outReason: string | null;
  locationCode: string | null;
  locationShortCode: string | null;
  /** Place of the location on the walk through the racks. */
  locationWalkSequence?: number | null;
  /** The box of identical pieces this piece belongs to; null for a pair with its own label. */
  caseCode?: string | null;
};

function toAllocationView(r: any): SaleAllocationView {
  return {
    ...toAllocation(r),
    shortRef: String(r.unitId).slice(0, 8),
    itemName: r.itemName,
    itemBrand: r.itemBrand,
    itemSizeLabel: r.itemSizeLabel,
    itemGtin: r.itemGtin,
    itemImageUrl: r.itemImageUrl,
    ownerKind: r.ownerKind,
    ownerName: r.ownerName,
    presence: r.presence,
    outReason: r.outReason,
    locationCode: r.locationCode,
    locationShortCode: r.locationShortCode,
    locationWalkSequence: r.locationWalkSequence === null || r.locationWalkSequence === undefined ? null : Number(r.locationWalkSequence),
    caseCode: r.caseCode ?? null,
  };
}

/** Every reservation still waiting for its parcel to leave. */
export async function listActiveAllocations(conn: WarehouseConn): Promise<SaleAllocationView[]> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`${ALLOCATION_VIEW} WHERE x."status" = 'ACTIVE' ORDER BY x."createdAt"`);
  return rows.map(toAllocationView);
}

/** Reservations and sales of the given lines (any status), newest first. */
export async function listAllocationsForLines(conn: WarehouseConn, lines: { channel: string; lineRef: string }[]): Promise<SaleAllocationView[]> {
  if (lines.length === 0) return [];
  const keys = lines.map((l) => `${String(l.channel).toUpperCase()}\u0001${l.lineRef}`);
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    ${ALLOCATION_VIEW}
    WHERE (x."channel" || chr(1) || coalesce(x."lineRef", '')) IN (${Prisma.join(keys)})
    ORDER BY x."createdAt" DESC`);
  return rows.map(toAllocationView);
}

/** Pairs that left for a sale, newest first (the page's "sorties récentes" and the return desk). */
export async function listRecentSales(conn: WarehouseConn, opts: { limit?: number; search?: string | null } = {}): Promise<SaleAllocationView[]> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const search = String(opts.search ?? "").trim();
  const like = `%${search.replace(/[%_\\]/g, "\\$&")}%`;
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    ${ALLOCATION_VIEW}
    WHERE x."status" = 'SHIPPED'
      AND (${search === ""} OR x."orderRef" ILIKE ${like} OR i."name" ILIKE ${like} OR i."gtin" = ${search} OR x."unitId" LIKE ${`${search.toLowerCase()}%`})
    ORDER BY x."shippedAt" DESC NULLS LAST
    LIMIT ${limit}`);
  return rows.map(toAllocationView);
}

export type SaleReturnRow = {
  unitId: string;
  shortRef: string;
  at: string;
  /** "Retour client", "Expédition annulée" or "Sortie annulée". */
  reason: string | null;
  note: string | null;
  channel: string | null;
  orderRef: string | null;
  returnRef: string | null;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  ownerKind: string;
  ownerName: string | null;
  presence: string;
  qcState: string;
  saleState: string;
  locationCode: string | null;
};

/** Pairs that came back into the stock after a sale, newest first, with what they are now. */
export async function listRecentReturns(conn: WarehouseConn, opts: { limit?: number } = {}): Promise<SaleReturnRow[]> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT m."unitId", m."createdAt" AS "at", m."reason", m."note", m."changes"->>'channel' AS "channel", m."changes"->>'orderRef' AS "orderRef",
           m."changes"->>'returnRef' AS "returnRef", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", u."ownerKind", p."name" AS "ownerName", u."presence", u."qcState", u."saleState", l."code" AS "locationCode"
    FROM "WarehouseMovement" m
    JOIN "WarehouseUnit" u ON u."id" = m."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
    LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    WHERE m."type" = 'CUSTOMER_RETURN'
    ORDER BY m."seq" DESC
    LIMIT ${limit}`);
  return rows.map((r) => ({ ...r, shortRef: String(r.unitId).slice(0, 8), at: iso(r.at) as string }));
}
