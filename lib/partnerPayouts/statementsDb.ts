import { Prisma } from "@prisma/client";
import { invalid, notFound } from "@/lib/warehouse/errors";
import type { PayoutConn } from "./db";
import { toRappen } from "./money";
import { buildAccountStatement, buildPayoutStatement, type AccountStatement, type PayoutStatement, type StatementEntry } from "./statements";
import type { LedgerKind, PayoutStatus } from "./types";

/**
 * Statement data from the ledger. `partnerId` is NEVER optional on the partner side: every query below carries it,
 * and a payout of another depositor is simply "not found".
 */

function toStatementEntry(r: any): StatementEntry {
  return {
    id: r.id,
    kind: r.kind as LedgerKind,
    amountRappen: toRappen(r.amountRappen),
    occurredAt: new Date(r.occurredAt),
    createdAt: new Date(r.createdAt),
    orderRef: r.orderRef ?? null,
    channel: r.channel ?? null,
    productName: r.productName ?? null,
    sizeLabel: r.sizeLabel ?? null,
    labelCode: r.labelCode ?? null,
    salePriceRappen: r.salePriceRappen === null || r.salePriceRappen === undefined ? null : toRappen(r.salePriceRappen),
    saleAllocationId: r.saleAllocationId ?? null,
    note: r.note ?? null,
    vatRateBp: Number(r.termsSnapshot?.commissionVatRateBp ?? 0) || 0,
    priceBasis: typeof r.termsSnapshot?.priceBasis === "string" ? r.termsSnapshot.priceBasis : null,
  };
}

/** Statement of one payout. With `partnerId` (the depositor's session) a foreign or draft payout is not found. */
export async function loadPayoutStatement(conn: PayoutConn, payoutId: string, scope: { partnerId?: string; visibleToPartner?: boolean } = {}): Promise<PayoutStatement> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT p."id", p."partnerId", p."statementNumber", p."status", p."createdAt", p."periodEnd", p."amountRappen", p."ibanSnapshot", p."holderSnapshot", p."bankReference",
           p."paidAt", pa."name" AS "partnerName", pa."key" AS "partnerKey"
    FROM "PartnerPayout" p JOIN "Partner" pa ON pa."id" = p."partnerId"
    WHERE p."id" = ${payoutId}
      ${scope.partnerId ? Prisma.sql`AND p."partnerId" = ${scope.partnerId}` : Prisma.empty}
      ${scope.visibleToPartner ? Prisma.sql`AND p."status" IN ('APPROVED', 'SENT', 'PAID')` : Prisma.empty}`);
  const p = rows[0];
  if (!p) throw notFound("Relevé");
  const entryRows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT e."id", e."kind", e."amountRappen", e."occurredAt", e."createdAt", e."orderRef", e."channel", e."productName", e."sizeLabel", e."labelCode",
           e."salePriceRappen", e."saleAllocationId", e."note", e."termsSnapshot"
    FROM "PartnerPayoutLine" l JOIN "PartnerLedgerEntry" e ON e."id" = l."ledgerEntryId"
    WHERE l."payoutId" = ${p.id} ${scope.partnerId ? Prisma.sql`AND e."partnerId" = ${scope.partnerId}` : Prisma.empty}
    ORDER BY e."occurredAt", e."id"`);
  return buildPayoutStatement({
    partnerName: p.partnerName,
    partnerKey: p.partnerKey,
    payout: {
      statementNumber: p.statementNumber,
      status: p.status as PayoutStatus,
      createdAt: new Date(p.createdAt),
      periodEnd: new Date(p.periodEnd),
      amountRappen: toRappen(p.amountRappen),
      ibanSnapshot: p.ibanSnapshot,
      holderSnapshot: p.holderSnapshot,
      bankReference: p.bankReference ?? null,
      paidAt: p.paidAt ? new Date(p.paidAt) : null,
    },
    entries: entryRows.map(toStatementEntry),
  });
}

const ACCOUNT_LIMIT = 5000;

/** Running account of one depositor between two instants (`from` included, `to` excluded). */
export async function loadAccountStatement(conn: PayoutConn, partnerId: string, range: { from: Date; to: Date }): Promise<AccountStatement> {
  if (range.to.getTime() <= range.from.getTime()) throw invalid("Période invalide : la fin doit suivre le début.");
  const partner = await conn.$queryRaw<{ name: string }[]>(Prisma.sql`SELECT "name" FROM "Partner" WHERE "id" = ${partnerId}`);
  if (!partner[0]) throw notFound("Partenaire");
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  const [opening, rows] = await Promise.all([
    conn.$queryRaw<{ total: string }[]>(Prisma.sql`
      SELECT coalesce(sum("amountRappen"), 0)::text AS "total" FROM "PartnerLedgerEntry"
      WHERE "partnerId" = ${partnerId} AND "createdAt" < (${from}::timestamptz AT TIME ZONE 'UTC')`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "kind", "amountRappen", "occurredAt", "createdAt", "orderRef", "channel", "productName", "sizeLabel", "labelCode", "salePriceRappen", "saleAllocationId", "note", "termsSnapshot"
      FROM "PartnerLedgerEntry"
      WHERE "partnerId" = ${partnerId} AND "createdAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND "createdAt" < (${to}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY "createdAt", "id" LIMIT ${ACCOUNT_LIMIT + 1}`),
  ]);
  const truncated = rows.length > ACCOUNT_LIMIT;
  return buildAccountStatement({
    partnerName: partner[0].name,
    from: range.from,
    to: new Date(range.to.getTime() - 1),
    openingRappen: toRappen(opening[0]?.total ?? "0"),
    entries: rows.slice(0, ACCOUNT_LIMIT).map(toStatementEntry),
    truncated,
  });
}
