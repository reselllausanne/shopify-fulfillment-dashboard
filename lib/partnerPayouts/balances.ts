import { Prisma } from "@prisma/client";
import { EARNING_SQL, iso, ts, type PayoutConn } from "./db";
import { toRappen } from "./money";
import type { BalanceBuckets } from "./engine";
import { profileStatusOf, type ProfileStatus } from "./profile";

/**
 * Balances per depositor, from the ledger. One aggregate query (entries joined to their payout line):
 *   inWindow   earning entries not in a payout, not yet payable
 *   available  earning entries not in a payout, payable now
 *   drafted    earning entries in a DRAFT payout
 *   owed       inWindow + available + drafted  (= the sum of the ledger: approved and sent payouts are already deducted)
 *   inPayment  approved + sent payouts (money on its way)
 * Same classification as engine.balanceBuckets (the pure version, tested).
 */

export type PartnerBalance = BalanceBuckets & {
  partnerId: string;
  partnerName: string;
  partnerKey: string;
  inPayment: number;
  paid: number;
  lastPayoutAt: string | null;
  saleCount: number;
  profile: ProfileStatus;
};

export async function partnerBalances(conn: PayoutConn, now: Date, opts: { partnerId?: string } = {}): Promise<PartnerBalance[]> {
  const only = opts.partnerId ? Prisma.sql`AND e."partnerId" = ${opts.partnerId}` : Prisma.empty;
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    WITH bal AS (
      SELECT e."partnerId",
        coalesce(sum(CASE WHEN l."id" IS NULL AND e."availableAt" >  ${ts(now)} THEN e."amountRappen" END), 0)::text AS "inWindow",
        coalesce(sum(CASE WHEN l."id" IS NULL AND e."availableAt" <= ${ts(now)} THEN e."amountRappen" END), 0)::text AS "available",
        coalesce(sum(CASE WHEN po."status" = 'DRAFT' THEN e."amountRappen" END), 0)::text AS "drafted",
        count(*) FILTER (WHERE e."kind" = 'SALE')::int AS "saleCount"
      FROM "PartnerLedgerEntry" e
      LEFT JOIN "PartnerPayoutLine" l ON l."ledgerEntryId" = e."id"
      LEFT JOIN "PartnerPayout" po ON po."id" = l."payoutId"
      WHERE e."kind" IN ${EARNING_SQL} ${only}
      GROUP BY e."partnerId"
    ), pay AS (
      SELECT "partnerId",
        coalesce(sum(CASE WHEN "status" IN ('APPROVED', 'SENT') THEN "amountRappen" END), 0)::text AS "inPayment",
        coalesce(sum(CASE WHEN "status" = 'PAID' THEN "amountRappen" END), 0)::text AS "paid",
        max("createdAt") FILTER (WHERE "status" IN ('APPROVED', 'SENT', 'PAID')) AS "lastPayoutAt"
      FROM "PartnerPayout" ${opts.partnerId ? Prisma.sql`WHERE "partnerId" = ${opts.partnerId}` : Prisma.empty} GROUP BY "partnerId"
    )
    SELECT p."id" AS "partnerId", p."name" AS "partnerName", p."key" AS "partnerKey", bal."inWindow", bal."available", bal."drafted", bal."saleCount",
           coalesce(pay."inPayment", '0') AS "inPayment", coalesce(pay."paid", '0') AS "paid", pay."lastPayoutAt",
           f."iban" IS NOT NULL AS "hasProfile", f."verifiedAt", f."pendingIban", f."holdUntil"
    FROM "Partner" p JOIN bal ON bal."partnerId" = p."id"
    LEFT JOIN pay ON pay."partnerId" = p."id"
    LEFT JOIN "PartnerPayoutProfile" f ON f."partnerId" = p."id"
    ${opts.partnerId ? Prisma.sql`WHERE p."id" = ${opts.partnerId}` : Prisma.empty}
    ORDER BY p."name"`);
  return rows.map((r): PartnerBalance => {
    const inWindow = toRappen(r.inWindow);
    const available = toRappen(r.available);
    const drafted = toRappen(r.drafted);
    return {
      partnerId: r.partnerId,
      partnerName: r.partnerName,
      partnerKey: r.partnerKey,
      inWindow,
      available,
      drafted,
      owed: inWindow + available + drafted,
      inPayment: toRappen(r.inPayment),
      paid: toRappen(r.paid),
      lastPayoutAt: iso(r.lastPayoutAt),
      saleCount: Number(r.saleCount ?? 0),
      profile: r.hasProfile
        ? profileStatusOf({ verifiedAt: r.verifiedAt ? new Date(r.verifiedAt) : null, pendingIban: r.pendingIban ?? null, holdUntil: r.holdUntil ? new Date(r.holdUntil) : null }, now)
        : "NONE",
    };
  });
}
