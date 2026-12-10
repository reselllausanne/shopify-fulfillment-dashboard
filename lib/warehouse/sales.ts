import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { gtinLookupVariants } from "./codes";
import type { WarehouseConn, WarehouseDb, WarehouseTx } from "./db";
import { conflict, invalid, isUniqueViolation, notFound } from "./errors";
import { runOperation, type OperationResult } from "./operations";
import type { ActorContext, BoxCondition, LocationKind, UnitCondition } from "./types";
import { applyUnitChangeTx, ensurePutawayTaskTx, lockUnitTx, moveOccupancyTx, releaseActiveTaskTx, type UnitRow } from "./units";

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

/**
 * Why a pair cannot leave for a sale (blockers), and what the operator must know (warnings).
 * `allowStorageOnly`: the channels already sold the pair, the warehouse records the fact. A pair that
 * was never given the sale right ("stockage seul") still leaves, with a warning on a deposit.
 */
export function saleReadiness(
  unit: Pick<UnitRow, "presence" | "qcState" | "saleState" | "ownerKind">,
  opts: { allowStorageOnly?: boolean } = {}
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
  if (unit.saleState === "STORAGE_ONLY") {
    if (!opts.allowStorageOnly) blockers.push("stockage seul");
    else if (unit.ownerKind === "PARTNER") warnings.push("Paire d'un déposant en « stockage seul » : la vente est enregistrée, l'autorisation de vente reste à régulariser.");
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

/** Insert the ACTIVE reservation and its movement. The unit is already locked by the caller. */
async function reserveTx(
  tx: WarehouseTx,
  unit: UnitRow,
  line: SaleLine,
  input: { allowStorageOnly?: boolean; terms?: Record<string, unknown> | null },
  ctx: ActorContext,
  opKey: string
): Promise<{ allocationId: string; unit: UnitRow; warnings: string[] }> {
  const { blockers, warnings } = saleReadiness(unit, { allowStorageOnly: input.allowStorageOnly });
  if (blockers.length) throw conflict("UNIT_STATE_CONFLICT", `Paire non réservable : ${blockers.join(", ")}.`, { blockers });
  const price = await tx.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "currency", "publicPrice"::text AS "publicPrice", "sellerNet"::text AS "sellerNet", "fees"::text AS "fees", "agreementId"
    FROM "WarehouseUnitPrice" WHERE "unitId" = ${unit.id} AND "status" = 'VALIDATED'`);
  const id = randomUUID();
  const terms = {
    ...(input.terms ?? {}),
    priceAtAllocation: price[0] ?? null,
    ownerKind: unit.ownerKind,
    ownerPartnerId: unit.ownerPartnerId,
    saleStateAtAllocation: unit.saleState,
  };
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
  await releaseActiveTaskTx(tx, unit.id, "OUT");
  await moveOccupancyTx(tx, { fromId: unit.currentLocationId, toId: null });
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
  /** Record the fact even when the pair never got the sale right (see saleReadiness). */
  allowStorageOnly?: boolean;
  terms?: Record<string, unknown> | null;
};

export async function reserveUnitForLine(
  db: WarehouseDb,
  input: ReserveInput,
  ctx: ActorContext
): Promise<OperationResult<{ allocationId: string; unitId: string; warnings: string[] }>> {
  const line = normalizeLine(input);
  return runOperation(db, { opKey: input.opKey, kind: "SALE_RESERVE", request: input, ctx }, async (tx) => {
    const unit = await lockUnitTx(tx, input.unitId);
    const active = await activeAllocationTx(tx, unit.id);
    // Scanning the same pair twice for the same line is not an error.
    if (active && sameLine(active, line)) return { allocationId: active.id, unitId: unit.id, warnings: [] };
    const r = await reserveTx(tx, unit, line, input, ctx, input.opKey);
    return { allocationId: r.allocationId, unitId: unit.id, warnings: r.warnings };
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
    await moveOccupancyTx(tx, { fromId: null, toId: loc[0].id });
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
        // The sale right is never given back by a return: it is a decision, taken after the control.
        saleState: qcState === "QUARANTINE" ? "BLOCKED" : "STORAGE_ONLY",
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
    await moveOccupancyTx(tx, { fromId: null, toId: loc[0].id, force: true });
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
         l."walkSequence" AS "locationWalkSequence"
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
  qcState: string;
  saleState: string;
  siteCode: string | null;
  locationId: string | null;
  locationCode: string | null;
  locationShortCode: string | null;
  locationKind: string | null;
  /** Place of the location on the walk through the racks. */
  locationWalkSequence?: number | null;
  receivedAt: string;
  blockers: string[];
  warnings: string[];
};

/**
 * Pairs physically present that answer to these GTINs and hold no active reservation, oldest first.
 * The shop's own pairs come before a deposit of the same age class (same GTIN, first in first out inside each owner kind).
 */
export async function listSaleCandidates(conn: WarehouseConn, gtins: string[], opts: { allowStorageOnly?: boolean } = {}): Promise<SaleCandidate[]> {
  const asked = new Map<string, string>();
  for (const g of gtins) {
    const raw = String(g ?? "").trim();
    if (!raw) continue;
    for (const v of gtinLookupVariants(raw)) if (!asked.has(v)) asked.set(v, raw);
  }
  if (asked.size === 0) return [];
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT u."id" AS "unitId", u."labelCode", a."value" AS "aliasGtin", u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand",
           i."sizeLabel" AS "itemSizeLabel", i."imageUrl" AS "itemImageUrl", u."ownerKind", p."name" AS "ownerName",
           u."presence", u."qcState", u."saleState", s."code" AS "siteCode", u."currentLocationId" AS "locationId",
           l."code" AS "locationCode", l."shortCode" AS "locationShortCode", l."kind" AS "locationKind",
           l."walkSequence" AS "locationWalkSequence", u."receivedAt"
    FROM "WarehouseItemAlias" a
    JOIN "WarehouseItem" i ON i."id" = a."itemId" AND i."status" <> 'MERGED'
    JOIN "WarehouseUnit" u ON u."itemId" = i."id" AND u."presence" = 'PRESENT'
    LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
    LEFT JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
    LEFT JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    WHERE a."namespace" = 'GTIN' AND a."value" IN (${Prisma.join([...asked.keys()])})
      AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE')
    ORDER BY (u."ownerKind" = 'OWN') DESC, u."receivedAt", u."id"`);
  const seen = new Set<string>();
  const out: SaleCandidate[] = [];
  for (const r of rows) {
    if (seen.has(r.unitId)) continue;
    seen.add(r.unitId);
    const { blockers, warnings } = saleReadiness(r, opts);
    out.push({
      unitId: r.unitId,
      shortRef: String(r.unitId).slice(0, 8),
      labelCode: r.labelCode,
      gtin: asked.get(r.aliasGtin) ?? r.aliasGtin,
      itemId: r.itemId,
      itemName: r.itemName,
      itemBrand: r.itemBrand,
      itemSizeLabel: r.itemSizeLabel,
      itemImageUrl: r.itemImageUrl,
      ownerKind: r.ownerKind,
      ownerName: r.ownerName,
      qcState: r.qcState,
      saleState: r.saleState,
      siteCode: r.siteCode,
      locationId: r.locationId,
      locationCode: r.locationCode,
      locationShortCode: r.locationShortCode,
      locationKind: r.locationKind,
      locationWalkSequence: r.locationWalkSequence === null || r.locationWalkSequence === undefined ? null : Number(r.locationWalkSequence),
      receivedAt: iso(r.receivedAt) as string,
      blockers,
      warnings,
    });
  }
  return out;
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
