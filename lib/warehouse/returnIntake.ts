import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { WarehouseDb, WarehouseTx } from "./db";
import { conflict, invalid } from "./errors";
import { itemFamilyOnSite } from "./familyFilter";
import { createItemTx, findItemsByGtin } from "./items";
import { normalizeGtin } from "./codes";
import { runOperation, type OperationResult } from "./operations";
import { buildPairLabelPayload, enqueuePrintJobTx, type PrintOutcome } from "./printing";
import { familyLabel } from "./productFamily";
import { proposeDestinations } from "./putaway";
import type { ActorContext, UnitSummary } from "./types";
import { createUnitTx, ensurePutawayTaskTx, getUnitSummary } from "./units";

/**
 * A customer return without our pair label (a pair that never was in the warehouse: bought for the order and
 * sent straight to the customer) enters the warehouse as our own stock, the only stock from now on. One pair
 * = one new identity with its label printed, put down at the receiving zone; a pair checked « ok » gets its
 * place on a rack level of its own family reserved at once (same model first), a doubtful one stays in
 * quarantine. When no level of its family has room, the answer says so: a rack has to be added.
 */

export type ReturnIntakeInput = {
  opKey: string;
  gtin: string;
  name: string;
  brand?: string | null;
  styleCode?: string | null;
  sizeLabel?: string | null;
  imageUrl?: string | null;
  /** Checked « ok » at the desk: it goes back to stock. Otherwise it waits in quarantine for customer service. */
  ok: boolean;
  orderRef?: string | null;
  returnRef?: string | null;
  note?: string | null;
  print?: boolean;
  /**
   * NO_ORDER: a pair in hand at packing that no open order waits for (surplus buy, order already gone). It enters the
   * stock like a checked return: own pair, label, rack place. Default: a customer return.
   */
  origin?: "CUSTOMER_RETURN" | "NO_ORDER";
  /**
   * References the pair came with (StockX order number, carrier AWB): written on the unit in the same transaction, so
   * a scan of the parcel number finds the pair again and the surplus can be traced to its buy.
   */
  externalRefs?: { namespace: string; value: string; note?: string | null }[];
};

const REF_NAMESPACE = /^[A-Z0-9_]{2,32}$/;

/** External references, cleaned: upper-case namespace, trimmed value, duplicates dropped; an invalid one is refused. */
export function cleanExternalRefs(refs: ReturnIntakeInput["externalRefs"]): { namespace: string; value: string; note: string | null }[] {
  const out: { namespace: string; value: string; note: string | null }[] = [];
  for (const r of refs ?? []) {
    const namespace = String(r?.namespace ?? "").trim().toUpperCase();
    const value = String(r?.value ?? "").trim();
    if (!value) continue;
    if (!REF_NAMESPACE.test(namespace) || value.length > 200) throw invalid("Référence externe invalide.");
    if (out.some((o) => o.namespace === namespace && o.value === value)) continue;
    out.push({ namespace, value, note: String(r?.note ?? "").trim() || null });
  }
  return out;
}

export type ReturnPlace = { code: string; shortCode: string } | null;

export type ReturnIntakeResult = {
  unit: UnitSummary;
  print: PrintOutcome;
  /** The rack level reserved for the pair (ok pairs), null when none is free or when it waits in quarantine. */
  place: ReturnPlace;
  /** Set when an ok pair found no free level of its family: a new rack (or level) has to be created. */
  noRoom: { family: string; familyLabel: string } | null;
  receivingCode: string;
};

type Landing = { siteId: string; siteCode: string; locationId: string; locationCode: string };

/** The receiving zone of the pilot site: where a returned pair is put down before it is shelved. */
async function landingTx(tx: WarehouseTx): Promise<Landing> {
  const rows = await tx.$queryRaw<Landing[]>(Prisma.sql`
    SELECT s."id" AS "siteId", s."code" AS "siteCode", l."id" AS "locationId", l."code" AS "locationCode"
    FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE l."kind" = 'RECEIVING' AND l."status" = 'ACTIVE' AND l."holdsUnits" = true AND s."status" = 'ACTIVE'
    ORDER BY s."code", l."code" LIMIT 1`);
  if (!rows[0]) throw conflict("CONFLICT", "Aucune zone de réception active : en créer une dans Emplacements avant de rentrer un retour.");
  return rows[0];
}

/** The reserved level of the pair's open putaway task, if any. */
async function reservedPlace(db: WarehouseDb, unitId: string): Promise<ReturnPlace> {
  const rows = await db.$queryRaw<{ code: string; shortCode: string }[]>(Prisma.sql`
    SELECT l."code", l."shortCode" FROM "WarehousePutawayTask" t JOIN "WarehouseLocation" l ON l."id" = t."proposedLocationId"
    WHERE t."unitId" = ${unitId} AND t."status" = 'RESERVED' LIMIT 1`);
  return rows[0] ?? null;
}

/** After a pair is back at a receiving zone with a putaway task: reserve its level now and say where (or that none is free). */
export async function placeReturnedPair(
  db: WarehouseDb,
  input: { siteId: string; unitId: string; itemId: string },
  ctx: ActorContext
): Promise<{ place: ReturnPlace; noRoom: ReturnIntakeResult["noRoom"] }> {
  // Already shelved (a second click after putting it away) or never meant for a rack: nothing to say.
  const open = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehousePutawayTask" WHERE "unitId" = ${input.unitId} AND "status" IN ('PENDING', 'RESERVED') LIMIT 1`);
  if (!open[0]) return { place: null, noRoom: null };
  await proposeDestinations(db, { siteId: input.siteId, unitIds: [input.unitId], limit: 1 }, ctx);
  const place = await reservedPlace(db, input.unitId);
  if (place) return { place, noRoom: null };
  const family = await itemFamilyOnSite(db, input.siteId, input.itemId);
  return { place: null, noRoom: { family, familyLabel: familyLabel(family) } };
}

export async function intakeCustomerReturn(db: WarehouseDb, input: ReturnIntakeInput, ctx: ActorContext): Promise<OperationResult<ReturnIntakeResult>> {
  const gtin = normalizeGtin(input.gtin);
  if (!gtin) throw invalid("Code-barres de la paire manquant ou invalide : impossible de la rentrer en stock.");
  const name = String(input.name ?? "").trim();
  if (!name) throw invalid("Nom de l'article manquant.");
  const note = [input.returnRef ? `Retour ${input.returnRef}` : null, input.orderRef ? `commande ${input.orderRef}` : null, input.note?.trim() || null].filter(Boolean).join(" · ") || null;
  const refs = cleanExternalRefs(input.externalRefs);
  const surplus = input.origin === "NO_ORDER";

  const done = await runOperation(db, { opKey: input.opKey, kind: "RETURN_INTAKE", request: input, ctx }, async (tx) => {
    const landing = await landingTx(tx);
    const found = (await findItemsByGtin(tx, gtin)).filter((i) => i.status !== "MERGED");
    const itemId =
      found[0]?.id ??
      (
        await createItemTx(
          tx,
          { gtin, name, brand: input.brand ?? null, styleCode: input.styleCode ?? null, sizeLabel: input.sizeLabel ?? null, imageUrl: input.imageUrl ?? null, catalogSource: "MANUAL" },
          ctx
        )
      ).item.id;
    const { unit } = await createUnitTx(
      tx,
      {
        siteId: landing.siteId,
        siteCode: landing.siteCode,
        itemId,
        ownerKind: "OWN",
        ownerPartnerId: null,
        agreementId: null,
        originType: surplus ? "RECOVERED" : "CUSTOMER_RETURN",
        locationId: landing.locationId,
        condition: input.ok ? "NEW" : "USED",
        boxCondition: input.ok ? "GOOD" : "UNKNOWN",
        conditionNote: input.ok ? null : input.note?.trim() || null,
        // The desk just looked at the pair: « ok » is the control. A doubt waits for customer service.
        qcState: input.ok ? "PASSED" : "QUARANTINE",
        // A surplus buy (new pair, no customer) is ours to sell at once; a customer return waits for the owner's word.
        saleState: !input.ok ? "BLOCKED" : surplus ? "SALE_AUTHORIZED" : "STORAGE_ONLY",
        movementType: "RECEIVE",
        note,
      },
      ctx,
      input.opKey
    );
    for (const r of refs) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseUnitExternalRef" ("id", "unitId", "namespace", "value", "note")
        VALUES (${randomUUID()}, ${unit.id}, ${r.namespace}, ${r.value}, ${r.note})`);
    }
    if (input.ok) {
      await ensurePutawayTaskTx(tx, { unitId: unit.id, siteId: landing.siteId, batchId: null, fromLocationId: landing.locationId, fromKind: "RECEIVING" }, ctx);
    }
    const print: PrintOutcome =
      input.print === false
        ? { status: "NOT_QUEUED", reason: "NO_STATION", message: "Impression non demandée." }
        : await enqueuePrintJobTx(
            tx,
            {
              siteId: landing.siteId,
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
    return { unitId: unit.id, itemId, siteId: landing.siteId, receivingCode: landing.locationCode, print };
  });
  const r = done as unknown as { unitId: string; itemId: string; siteId: string; receivingCode: string; print: PrintOutcome };
  // Same as the reception desk: the pair is recorded, a place that cannot be reserved now is not an error of the entry.
  const placed = input.ok ? await placeReturnedPair(db, { siteId: r.siteId, unitId: r.unitId, itemId: r.itemId }, ctx).catch(() => ({ place: null, noRoom: null })) : { place: null, noRoom: null };
  return { ...done, unit: await getUnitSummary(db, r.unitId), print: r.print, place: placed.place, noRoom: placed.noRoom, receivingCode: r.receivingCode } as unknown as OperationResult<ReturnIntakeResult>;
}
