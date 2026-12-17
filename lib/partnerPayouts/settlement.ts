import { Prisma } from "@prisma/client";
import { ts, lockPartnerTx, withTx, type PayoutConn, type PayoutDb } from "./db";
import { computeReversalEntries, computeSaleEntries, settlementAction, type SaleSkipReason } from "./engine";
import { returnStateOf, saleFactsFromAllocation, termsFromAgreement, type AllocationRow } from "./facts";
import { entriesForAllocation, insertEntriesTx, lockedEntryIds } from "./ledger";
import { notifySettledSales, type SettledSale } from "./saleNotify";
import type { AgreementTerms } from "./types";

/**
 * Settlement, database side: finds the allocations that changed, loads the facts, asks the pure engine, writes the
 * entries (idempotent). It READS the warehouse tables and WRITES only PartnerLedgerEntry and PartnerPayoutCursor.
 */

const CURSOR = "settle";
const SINCE = "since";
/** A row changed less than 30 seconds ago may belong to a transaction still open: the cursor does not pass it yet (see the SQL below). */

export type SettleOutcome =
  | { allocationId: string; action: "NONE" }
  | { allocationId: string; action: "SETTLED"; created: number; partnerId: string }
  | { allocationId: string; action: "REVERSED"; created: number }
  | { allocationId: string; action: "SKIPPED"; reason: SaleSkipReason; detail: string };

const ALLOCATION_COLUMNS = Prisma.sql`a."id", a."unitId", a."channel", a."orderRef", a."status", a."terms", a."shippedAt", a."updatedAt",
  u."ownerKind", u."ownerPartnerId", u."labelCode", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel"`;
const ALLOCATION_FROM = Prisma.sql`FROM "WarehouseSaleAllocation" a JOIN "WarehouseUnit" u ON u."id" = a."unitId" JOIN "WarehouseItem" i ON i."id" = u."itemId"`;

/** The agreement version in force when the parcel left: valid at that instant, never a draft. */
export async function agreementAt(conn: PayoutConn, partnerId: string, at: Date): Promise<AgreementTerms | null> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "version", "currency", "commissionRate"::text AS "commissionRate", "fixedFee"::text AS "fixedFee", "commissionMinRappen", "handlingFeeRappen",
           "returnWindowDays", "minPayoutRappen", "payoutFrequency", "refundFeesOnReturn", "priceBasis", "commissionVatRateBp"
    FROM "WarehouseDepositAgreement"
    WHERE "partnerId" = ${partnerId} AND "status" IN ('ACTIVE', 'ENDED')
      AND ("validFrom" IS NULL OR "validFrom" <= ${ts(at)}) AND ("validTo" IS NULL OR "validTo" > ${ts(at)})
    ORDER BY "version" DESC LIMIT 1`);
  return rows[0] ? termsFromAgreement(rows[0]) : null;
}

/** The terms in force today (payout frequency and minimum). Null = no agreement: the owner defaults apply. */
export async function currentAgreement(conn: PayoutConn, partnerId: string): Promise<AgreementTerms | null> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "version", "currency", "commissionRate"::text AS "commissionRate", "fixedFee"::text AS "fixedFee", "commissionMinRappen", "handlingFeeRappen",
           "returnWindowDays", "minPayoutRappen", "payoutFrequency", "refundFeesOnReturn", "priceBasis", "commissionVatRateBp"
    FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${partnerId} AND "status" = 'ACTIVE' LIMIT 1`);
  return rows[0] ? termsFromAgreement(rows[0]) : null;
}

async function loadAllocation(conn: PayoutConn, allocationId: string): Promise<AllocationRow | null> {
  const rows = await conn.$queryRaw<AllocationRow[]>(Prisma.sql`SELECT ${ALLOCATION_COLUMNS} ${ALLOCATION_FROM} WHERE a."id" = ${allocationId}`);
  return rows[0] ?? null;
}

/**
 * Settles one reservation (shipped → sale entries, returned → reversal entries). One transaction, one depositor
 * lock, idempotent: calling it again for the same facts writes nothing.
 * `override` is a person's answer for a sale that had no price (see unsettledSales).
 */
export async function settleAllocation(
  db: PayoutDb,
  allocationId: string,
  opts: { now: Date; actor?: string; override?: { salePriceRappen: number; note: string } } = { now: new Date() }
): Promise<SettleOutcome> {
  return withTx(db, async (tx) => {
    const row = await loadAllocation(tx, allocationId);
    if (!row) return { allocationId, action: "NONE" };
    const state = returnStateOf(row);
    const action = settlementAction({ status: row.status, returnedAt: state.returnedAt, shipmentCancelledAt: state.shipmentCancelledAt });
    const partnerId = String(row.terms?.ownerPartnerId ?? row.ownerPartnerId ?? "");
    const isPartnerPair = String(row.terms?.ownerKind ?? row.ownerKind ?? "") === "PARTNER" && partnerId !== "";
    if (!isPartnerPair || action === "NONE") return { allocationId, action: "NONE" };
    await lockPartnerTx(tx, partnerId);

    if (action === "REVERSE") {
      const originals = await entriesForAllocation(tx, allocationId);
      if (originals.length === 0) return { allocationId, action: "NONE" }; // never settled: nothing to cancel
      const locked = await lockedEntryIds(tx, originals.map((o) => o.id));
      const returnedAt = new Date(state.returnedAt ?? state.shipmentCancelledAt ?? opts.now);
      const reversals = computeReversalEntries({ allocationId, originals, lockedIds: locked, returnedAt, now: opts.now, returnKind: state.returnKind });
      const { inserted } = await insertEntriesTx(tx, reversals);
      return { allocationId, action: "REVERSED", created: inserted };
    }

    const facts = saleFactsFromAllocation(row, opts.override ? { salePriceRappen: opts.override.salePriceRappen } : undefined);
    if (!facts) return { allocationId, action: "NONE" };
    const terms = await agreementAt(tx, facts.partnerId, facts.shippedAt);
    const result = computeSaleEntries(facts, terms);
    if (!result.ok) return { allocationId, action: "SKIPPED", reason: result.reason, detail: result.detail };
    const entries = opts.override
      ? result.entries.map((e) => ({ ...e, createdBy: opts.actor ?? e.createdBy, note: e.kind === "SALE" ? `Prix saisi à la main : ${opts.override!.note}` : e.note }))
      : result.entries;
    const { inserted } = await insertEntriesTx(tx, entries);
    return { allocationId, action: "SETTLED", created: inserted, partnerId: facts.partnerId };
  });
}

// ───────────── cursor ─────────────

/** Creates the cursor on first use: at PARTNER_PAYOUTS_SINCE, or at the moment the loop first runs (no past sale is settled by surprise). */
export async function ensureCursor(db: PayoutDb, since: Date | null): Promise<void> {
  const start = since ? Prisma.sql`${ts(since)}` : Prisma.sql`(date_trunc('milliseconds', now()) - interval '30 seconds')::timestamp(3)`;
  await db.$executeRaw(Prisma.sql`INSERT INTO "PartnerPayoutCursor" ("name", "cursorAt", "cursorId") VALUES (${CURSOR}, ${start}, '') ON CONFLICT ("name") DO NOTHING`);
  await db.$executeRaw(Prisma.sql`INSERT INTO "PartnerPayoutCursor" ("name", "cursorAt", "cursorId") VALUES (${SINCE}, ${start}, '') ON CONFLICT ("name") DO NOTHING`);
}

export type BatchReport = {
  scanned: number;
  settled: number;
  reversed: number;
  entries: number;
  skipped: { allocationId: string; reason: SaleSkipReason }[];
  failed: number;
  failedIds: string[];
  more: boolean;
  /** Sale emails: partners written to, mails that left (0 when no user asked for them or the mailer is off). */
  emails: { partners: number; sent: number };
};

/**
 * One pass of the loop: the next `limit` changed allocations of depositor pairs after the cursor, settled one by
 * one. Indexed on (updatedAt, id), bounded by LIMIT. A failing allocation is logged and retried next pass (the cursor
 * stays before it); the others are not held back.
 */
export async function settleBatch(db: PayoutDb, opts: { now: Date; limit?: number; giveUp?: ReadonlySet<string>; notify?: boolean }): Promise<BatchReport> {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  const report: BatchReport = { scanned: 0, settled: 0, reversed: 0, entries: 0, skipped: [], failed: 0, failedIds: [], more: false, emails: { partners: 0, sent: 0 } };
  const cur = await db.$queryRaw<{ cursorAt: Date; cursorId: string; bound: Date }[]>(Prisma.sql`
    SELECT "cursorAt", "cursorId", (date_trunc('milliseconds', now()) - interval '30 seconds')::timestamp(3) AS "bound"
    FROM "PartnerPayoutCursor" WHERE "name" = ${CURSOR}`);
  if (!cur[0]) return report;
  const { cursorAt, cursorId, bound } = cur[0];
  const page = await db.$queryRaw<{ id: string; updatedAt: Date }[]>(Prisma.sql`
    SELECT a."id", a."updatedAt" FROM "WarehouseSaleAllocation" a
    JOIN "WarehouseUnit" u ON u."id" = a."unitId"
    WHERE (a."updatedAt", a."id") > (${ts(new Date(cursorAt))}, ${cursorId})
      AND a."updatedAt" <= ${ts(new Date(bound))}
      AND a."status" IN ('SHIPPED', 'RELEASED')
      AND coalesce(a."terms"->>'ownerKind', u."ownerKind") = 'PARTNER'
    ORDER BY a."updatedAt", a."id" LIMIT ${limit}`);
  report.scanned = page.length;
  let firstFailure: { updatedAt: Date; id: string } | null = null;
  const settledSales: SettledSale[] = [];
  for (const r of page) {
    try {
      const out = await settleAllocation(db, r.id, { now: opts.now });
      if (out.action === "SETTLED") {
        report.settled += 1;
        report.entries += out.created;
        // Only a sale written now (idempotent re-reads create nothing and send nothing).
        if (out.created > 0) settledSales.push({ partnerId: out.partnerId, allocationId: out.allocationId });
      }
      else if (out.action === "REVERSED") (report.reversed += 1, (report.entries += out.created));
      else if (out.action === "SKIPPED") report.skipped.push({ allocationId: out.allocationId, reason: out.reason });
    } catch (err) {
      report.failed += 1;
      report.failedIds.push(r.id);
      // A row that keeps failing (the loop gives up on it) never holds the others back; it shows in the unsettled list.
      if (!opts.giveUp?.has(r.id)) firstFailure ??= { updatedAt: new Date(r.updatedAt), id: r.id };
      console.error("[partner-payouts] settle failed", r.id, err instanceof Error ? err.message : String(err));
    }
  }
  report.more = page.length === limit;
  // Move the cursor: before the first failure (it is retried), else to the last row, else up to the bound.
  if (firstFailure) {
    await setCursor(db, new Date(firstFailure.updatedAt), firstFailure.id, true);
  } else if (page.length === limit) {
    const last = page[page.length - 1];
    await setCursor(db, new Date(last.updatedAt), last.id, false);
  } else {
    await setCursor(db, new Date(bound), "￿", false);
  }
  // Emails after the transactions, never inside them: a mail that fails changes nothing in the ledger.
  if (opts.notify !== false && settledSales.length > 0) report.emails = await notifySettledSales(db, settledSales);
  return report;
}

/** `before`: stop just before this row (so it is read again). Never moves backwards. */
async function setCursor(db: PayoutDb, at: Date, id: string, before: boolean): Promise<void> {
  // "Just before (at, id)" = the position of the row that precedes it: (at, id) minus nothing is not expressible, so
  // step the time back by one millisecond and rely on the idempotent settlement for the rows read twice.
  const target = before ? new Date(at.getTime() - 1) : at;
  await db.$executeRaw(Prisma.sql`
    UPDATE "PartnerPayoutCursor" SET "cursorAt" = ${ts(target)}, "cursorId" = ${before ? "" : id}, "updatedAt" = now()
    WHERE "name" = ${CURSOR} AND ("cursorAt", "cursorId") < (${ts(target)}, ${before ? "" : id})`);
}

export type UnsettledSale = { allocationId: string; orderRef: string; channel: string; partnerId: string; partnerName: string | null; productName: string | null; sizeLabel: string | null; shippedAt: string; reason: string };

/**
 * Sales of depositor pairs that left since the payouts were switched on and have no sale entry: no price at
 * reservation, no agreement at that date... A person looks at them (indexed scan of recent allocations, bounded).
 */
export async function unsettledSales(conn: PayoutConn, opts: { limit?: number } = {}): Promise<UnsettledSale[]> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 100));
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT a."id", a."orderRef", a."channel", a."terms", a."shippedAt", p."id" AS "partnerId", p."name" AS "partnerName", i."name" AS "itemName", i."sizeLabel"
    FROM "WarehouseSaleAllocation" a
    JOIN "WarehouseUnit" u ON u."id" = a."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    JOIN "Partner" p ON p."id" = coalesce(a."terms"->>'ownerPartnerId', u."ownerPartnerId")
    WHERE a."status" = 'SHIPPED' AND coalesce(a."terms"->>'ownerKind', u."ownerKind") = 'PARTNER'
      AND a."terms"->>'returnedAt' IS NULL
      AND a."shippedAt" >= (SELECT "cursorAt" FROM "PartnerPayoutCursor" WHERE "name" = ${SINCE})
      AND a."updatedAt" <= now() - interval '2 minutes'
      AND NOT EXISTS (SELECT 1 FROM "PartnerLedgerEntry" e WHERE e."idempotencyKey" = 'sale:' || a."id" || ':SALE')
    ORDER BY a."shippedAt" DESC LIMIT ${limit}`);
  const out: UnsettledSale[] = [];
  for (const r of rows) {
    const hasPrice = r.terms?.priceAtAllocation && (r.terms.priceAtAllocation.publicPrice || r.terms.priceAtAllocation.sellerNet);
    out.push({
      allocationId: r.id,
      orderRef: r.orderRef,
      channel: r.channel,
      partnerId: r.partnerId,
      partnerName: r.partnerName,
      productName: r.itemName,
      sizeLabel: r.sizeLabel,
      shippedAt: new Date(r.shippedAt).toISOString(),
      reason: hasPrice ? "Aucun accord de dépôt en vigueur à la date de la vente (ou prix hors limites)." : "Aucun prix validé sur la paire au moment de la réservation.",
    });
  }
  return out;
}
