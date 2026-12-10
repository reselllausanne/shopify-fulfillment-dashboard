import { Prisma } from "@prisma/client";
import { DEFAULT_FREQUENCY, DEFAULT_MIN_PAYOUT_RAPPEN } from "./config";
import { EARNING_SQL, iso, ts, type PayoutConn } from "./db";
import { partnerBalances } from "./balances";
import { toRappen } from "./money";
import { nextPeriodStart } from "./schedule";
import { getProfile, toProfileView, type ProfileView } from "./profileDb";
import { profileIssue } from "./profile";
import { currentAgreement } from "./settlement";
import type { PayoutStatus } from "./types";

/**
 * What a depositor sees of his own money. EVERY function takes the partner id as its first data argument and puts it
 * in every query: the id comes from the signed session, never from the request (see api/partner.ts).
 */

export type PartnerBalanceView = {
  /** Sold, parcel left, still in the return window. */
  pending: number;
  /** Payable at the next run (payable now, plus what a draft already holds). */
  available: number;
  /** Approved or sent, on its way to the bank. */
  inPayment: number;
  /** Already paid to the bank account. */
  paid: number;
  /** pending + available. */
  owed: number;
  currency: "CHF";
  next: {
    /** The next scheduled run. */
    date: string;
    frequency: string;
    /** What that run would pay, null when below the minimum or nothing payable. */
    amountRappen: number | null;
    minimumRappen: number;
    /** Why nothing would be paid (below the minimum, details missing, on hold...). */
    blockedBy: string | null;
  };
};

export async function getPartnerBalance(conn: PayoutConn, partnerId: string, now: Date): Promise<PartnerBalanceView> {
  const [rows, agreement, profile] = await Promise.all([partnerBalances(conn, now, { partnerId }), currentAgreement(conn, partnerId), getProfile(conn, partnerId)]);
  const b = rows[0];
  const frequency = agreement?.payoutFrequency ?? DEFAULT_FREQUENCY;
  const minimum = agreement?.minPayoutRappen ?? DEFAULT_MIN_PAYOUT_RAPPEN;
  const date = nextPeriodStart(frequency, now);
  const payable = await conn.$queryRaw<{ total: string; n: number }[]>(Prisma.sql`
    SELECT coalesce(sum(e."amountRappen"), 0)::text AS "total", count(*)::int AS "n" FROM "PartnerLedgerEntry" e
    WHERE e."partnerId" = ${partnerId} AND e."kind" IN ${EARNING_SQL} AND e."availableAt" <= ${ts(date)}
      AND NOT EXISTS (SELECT 1 FROM "PartnerPayoutLine" l JOIN "PartnerPayout" p ON p."id" = l."payoutId" WHERE l."ledgerEntryId" = e."id" AND p."status" <> 'DRAFT')`);
  const amount = toRappen(payable[0]?.total ?? "0");
  const issue = profileIssue(profile ? { iban: profile.iban, accountHolder: profile.accountHolder, bic: profile.bic, verifiedAt: profile.verifiedAt, pendingIban: profile.pendingIban, holdUntil: profile.holdUntil } : null, date);
  let blockedBy: string | null = null;
  if (amount <= 0) blockedBy = "Rien de payable à cette date.";
  else if (amount < minimum) blockedBy = "Sous le minimum de versement.";
  else if (issue) blockedBy = issue;
  return {
    pending: b?.inWindow ?? 0,
    available: (b?.available ?? 0) + (b?.drafted ?? 0),
    inPayment: b?.inPayment ?? 0,
    paid: b?.paid ?? 0,
    owed: (b?.owed ?? 0),
    currency: "CHF",
    next: { date: date.toISOString(), frequency, amountRappen: blockedBy ? null : amount, minimumRappen: minimum, blockedBy },
  };
}

export type PartnerStatementItem = { id: string; statementNumber: string; status: PayoutStatus; amountRappen: number; periodEnd: string; createdAt: string; paidAt: string | null };

/** Statements of the depositor (drafts and cancelled payouts are not his business). */
export async function listPartnerStatements(conn: PayoutConn, partnerId: string, opts: { limit?: number; offset?: number } = {}): Promise<{ items: PartnerStatementItem[]; total: number }> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
  const offset = Math.max(0, opts.offset ?? 0);
  const [rows, total] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "statementNumber", "status", "amountRappen", "periodEnd", "createdAt", "paidAt" FROM "PartnerPayout"
      WHERE "partnerId" = ${partnerId} AND "status" IN ('APPROVED', 'SENT', 'PAID') ORDER BY "createdAt" DESC, "id" DESC LIMIT ${limit} OFFSET ${offset}`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS "n" FROM "PartnerPayout" WHERE "partnerId" = ${partnerId} AND "status" IN ('APPROVED', 'SENT', 'PAID')`),
  ]);
  return {
    items: rows.map((r) => ({ id: r.id, statementNumber: r.statementNumber, status: r.status, amountRappen: toRappen(r.amountRappen), periodEnd: iso(r.periodEnd) as string, createdAt: iso(r.createdAt) as string, paidAt: iso(r.paidAt) })),
    total: Number(total[0]?.n ?? 0),
  };
}

export type PartnerSaleLine = {
  id: string;
  date: string;
  orderRef: string | null;
  channel: string | null;
  productName: string | null;
  sizeLabel: string | null;
  labelCode: string | null;
  salePriceRappen: number;
  commissionRappen: number;
  feesRappen: number;
  /** Return reversals on this sale. */
  returnedRappen: number;
  netRappen: number;
  availableAt: string;
  /** IN_WINDOW | AVAILABLE | IN_PAYOUT | PAID | RETURNED */
  state: "IN_WINDOW" | "AVAILABLE" | "IN_PAYOUT" | "PAID" | "RETURNED";
  statementNumber: string | null;
};

/** One line per pair sold, newest first, paginated. */
export async function listPartnerSales(conn: PayoutConn, partnerId: string, now: Date, opts: { limit?: number; offset?: number } = {}): Promise<{ items: PartnerSaleLine[]; total: number }> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
  const offset = Math.max(0, opts.offset ?? 0);
  const [rows, total] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT s."id", s."occurredAt", s."orderRef", s."channel", s."productName", s."sizeLabel", s."labelCode", s."salePriceRappen", s."amountRappen" AS "sale", s."availableAt",
        (SELECT coalesce(sum(x."amountRappen"), 0) FROM "PartnerLedgerEntry" x WHERE x."partnerId" = ${partnerId} AND x."saleAllocationId" = s."saleAllocationId" AND x."kind" = 'COMMISSION')::text AS "commission",
        (SELECT coalesce(sum(x."amountRappen"), 0) FROM "PartnerLedgerEntry" x WHERE x."partnerId" = ${partnerId} AND x."saleAllocationId" = s."saleAllocationId" AND x."kind" = 'FEE')::text AS "fees",
        (SELECT coalesce(sum(x."amountRappen"), 0) FROM "PartnerLedgerEntry" x WHERE x."partnerId" = ${partnerId} AND x."saleAllocationId" = s."saleAllocationId" AND x."kind" = 'RETURN_REVERSAL')::text AS "returned",
        (SELECT p."status" FROM "PartnerPayoutLine" l JOIN "PartnerPayout" p ON p."id" = l."payoutId" WHERE l."ledgerEntryId" = s."id") AS "payoutStatus",
        (SELECT p."statementNumber" FROM "PartnerPayoutLine" l JOIN "PartnerPayout" p ON p."id" = l."payoutId" WHERE l."ledgerEntryId" = s."id" AND p."status" IN ('APPROVED', 'SENT', 'PAID')) AS "statementNumber",
        EXISTS (SELECT 1 FROM "PartnerLedgerEntry" r WHERE r."partnerId" = ${partnerId} AND r."saleAllocationId" = s."saleAllocationId" AND r."kind" = 'RETURN_REVERSAL' AND r."termsSnapshot"->>'reverses' = 'SALE') AS "isReturned"
      FROM "PartnerLedgerEntry" s
      WHERE s."partnerId" = ${partnerId} AND s."kind" = 'SALE'
      ORDER BY s."occurredAt" DESC, s."id" DESC LIMIT ${limit} OFFSET ${offset}`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS "n" FROM "PartnerLedgerEntry" WHERE "partnerId" = ${partnerId} AND "kind" = 'SALE'`),
  ]);
  const items = rows.map((r): PartnerSaleLine => {
    const sale = toRappen(r.sale);
    const commission = toRappen(r.commission);
    const fees = toRappen(r.fees);
    const returned = toRappen(r.returned);
    const availableAt = new Date(r.availableAt);
    const state: PartnerSaleLine["state"] = r.isReturned
      ? "RETURNED"
      : r.payoutStatus === "PAID"
        ? "PAID"
        : r.payoutStatus
          ? "IN_PAYOUT"
          : availableAt.getTime() > now.getTime()
            ? "IN_WINDOW"
            : "AVAILABLE";
    return {
      id: r.id,
      date: iso(r.occurredAt) as string,
      orderRef: r.orderRef ?? null,
      channel: r.channel ?? null,
      productName: r.productName ?? null,
      sizeLabel: r.sizeLabel ?? null,
      labelCode: r.labelCode ?? null,
      salePriceRappen: toRappen(r.salePriceRappen ?? sale),
      commissionRappen: commission,
      feesRappen: fees,
      returnedRappen: returned,
      netRappen: sale + commission + fees + returned,
      availableAt: availableAt.toISOString(),
      state,
      statementNumber: r.statementNumber ?? null,
    };
  });
  return { items, total: Number(total[0]?.n ?? 0) };
}

export async function getPartnerProfileView(conn: PayoutConn, partnerId: string, now: Date): Promise<ProfileView> {
  return toProfileView(await getProfile(conn, partnerId), now);
}
