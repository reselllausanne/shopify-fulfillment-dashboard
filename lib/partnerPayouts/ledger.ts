import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { conflict, invalid } from "@/lib/warehouse/errors";
import { ts, lockPartnerTx, withTx, type PayoutConn, type PayoutDb, type PayoutTx } from "./db";
import { assertRappen, toRappen } from "./money";
import type { LedgerEntryRow, LedgerKind, NewLedgerEntry } from "./types";

/** Ledger writes and reads. The table is append-only (trigger): a mistake is corrected by a new entry. */

/** Writes the entries; one already there (same idempotency key) is left alone. Returns how many were new. */
export async function insertEntriesTx(tx: PayoutTx, entries: NewLedgerEntry[]): Promise<{ inserted: number; ids: string[] }> {
  const ids: string[] = [];
  for (const e of entries) {
    assertRappen(e.amountRappen);
    const id = randomUUID();
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO "PartnerLedgerEntry"
        ("id", "partnerId", "kind", "amountRappen", "currency", "unitId", "saleAllocationId", "orderRef", "channel", "productName", "sizeLabel",
         "labelCode", "salePriceRappen", "agreementId", "agreementVersion", "termsSnapshot", "relatedEntryId", "occurredAt", "availableAt",
         "idempotencyKey", "createdBy", "note")
      VALUES
        (${id}, ${e.partnerId}, ${e.kind}, ${BigInt(e.amountRappen)}, ${e.currency}, ${e.unitId}, ${e.saleAllocationId}, ${e.orderRef}, ${e.channel},
         ${e.productName}, ${e.sizeLabel}, ${e.labelCode}, ${e.salePriceRappen === null ? null : BigInt(e.salePriceRappen)}, ${e.agreementId},
         ${e.agreementVersion}, ${e.termsSnapshot ? JSON.stringify(e.termsSnapshot) : null}::jsonb, ${e.relatedEntryId}, ${ts(e.occurredAt)},
         ${ts(e.availableAt)}, ${e.idempotencyKey}, ${e.createdBy}, ${e.note})
      ON CONFLICT ("idempotencyKey") DO NOTHING
      RETURNING "id"`);
    if (rows[0]) ids.push(rows[0].id);
  }
  return { inserted: ids.length, ids };
}

const ENTRY_COLUMNS = Prisma.sql`e."id", e."partnerId", e."kind", e."amountRappen", e."currency", e."unitId", e."saleAllocationId", e."orderRef", e."channel",
  e."productName", e."sizeLabel", e."labelCode", e."salePriceRappen", e."agreementId", e."agreementVersion", e."termsSnapshot", e."relatedEntryId",
  e."occurredAt", e."availableAt", e."idempotencyKey", e."createdAt", e."createdBy", e."note"`;

export function toEntryRow(r: any): LedgerEntryRow {
  return {
    id: r.id,
    partnerId: r.partnerId,
    kind: r.kind as LedgerKind,
    amountRappen: toRappen(r.amountRappen),
    currency: "CHF",
    unitId: r.unitId ?? null,
    saleAllocationId: r.saleAllocationId ?? null,
    orderRef: r.orderRef ?? null,
    channel: r.channel ?? null,
    productName: r.productName ?? null,
    sizeLabel: r.sizeLabel ?? null,
    labelCode: r.labelCode ?? null,
    salePriceRappen: r.salePriceRappen === null || r.salePriceRappen === undefined ? null : toRappen(r.salePriceRappen),
    agreementId: r.agreementId ?? null,
    agreementVersion: r.agreementVersion ?? null,
    termsSnapshot: (r.termsSnapshot as Record<string, unknown> | null) ?? null,
    relatedEntryId: r.relatedEntryId ?? null,
    occurredAt: new Date(r.occurredAt),
    availableAt: new Date(r.availableAt),
    idempotencyKey: r.idempotencyKey,
    createdAt: new Date(r.createdAt),
    createdBy: r.createdBy,
    note: r.note ?? null,
  };
}

/** The sale entries written for one reservation (indexed on saleAllocationId). */
export async function entriesForAllocation(conn: PayoutConn, allocationId: string): Promise<LedgerEntryRow[]> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT ${ENTRY_COLUMNS} FROM "PartnerLedgerEntry" e
    WHERE e."saleAllocationId" = ${allocationId} AND e."kind" IN ('SALE', 'COMMISSION', 'FEE') ORDER BY e."createdAt", e."id"`);
  return rows.map(toEntryRow);
}

/** Which of these entries already sit in a payout. */
export async function lockedEntryIds(conn: PayoutConn, entryIds: string[]): Promise<Set<string>> {
  if (entryIds.length === 0) return new Set();
  const rows = await conn.$queryRaw<{ ledgerEntryId: string }[]>(Prisma.sql`
    SELECT "ledgerEntryId" FROM "PartnerPayoutLine" WHERE "ledgerEntryId" IN (${Prisma.join(entryIds)})`);
  return new Set(rows.map((r) => r.ledgerEntryId));
}

export type AdjustmentInput = {
  partnerId: string;
  /** Signed, integer rappen, never zero. */
  amountRappen: number;
  /** Mandatory: what the adjustment is for. */
  note: string;
  actor: string;
  /** Replays of one gesture are the same adjustment. */
  opKey: string;
  now: Date;
  /** Payable from this date (default: now). */
  availableAt?: Date;
};

/** A manual correction. The note is mandatory and the author is recorded; it is paid out like any other entry. */
export async function addAdjustment(db: PayoutDb, input: AdjustmentInput): Promise<{ id: string; created: boolean }> {
  const note = String(input.note ?? "").replace(/\s+/g, " ").trim();
  if (note.length < 5) throw invalid("Motif requis (5 caractères au moins) pour un ajustement.");
  if (!Number.isSafeInteger(input.amountRappen) || input.amountRappen === 0) throw invalid("Montant invalide : un nombre entier de centimes, différent de zéro.");
  if (Math.abs(input.amountRappen) > 100_000_000) throw invalid("Montant hors limites (CHF 1 000 000 au plus).");
  if (!/^[A-Za-z0-9:_.-]{8,120}$/.test(input.opKey)) throw invalid("Clé d'action invalide.");
  return withTx(db, async (tx) => {
    const partner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${input.partnerId}`);
    if (!partner[0]) throw invalid("Partenaire inconnu.");
    await lockPartnerTx(tx, input.partnerId);
    const { ids } = await insertEntriesTx(tx, [
      {
        partnerId: input.partnerId,
        kind: "ADJUSTMENT",
        amountRappen: input.amountRappen,
        currency: "CHF",
        unitId: null,
        saleAllocationId: null,
        orderRef: null,
        channel: null,
        productName: null,
        sizeLabel: null,
        labelCode: null,
        salePriceRappen: null,
        agreementId: null,
        agreementVersion: null,
        termsSnapshot: null,
        relatedEntryId: null,
        occurredAt: input.now,
        availableAt: input.availableAt ?? input.now,
        idempotencyKey: `adjust:${input.opKey}`,
        createdBy: input.actor,
        note,
      },
    ]);
    if (ids[0]) return { id: ids[0], created: true };
    const same = await tx.$queryRaw<{ id: string; partnerId: string; amountRappen: bigint }[]>(Prisma.sql`
      SELECT "id", "partnerId", "amountRappen" FROM "PartnerLedgerEntry" WHERE "idempotencyKey" = ${`adjust:${input.opKey}`}`);
    if (!same[0] || same[0].partnerId !== input.partnerId || toRappen(same[0].amountRappen) !== input.amountRappen) {
      throw conflict("OPKEY_REUSED", "Cette clé d'action a déjà servi pour un autre ajustement.");
    }
    return { id: same[0].id, created: false };
  });
}
