import { Prisma } from "@prisma/client";
import { iso, type PayoutConn } from "./db";
import { partnerBalances, type PartnerBalance } from "./balances";
import { toRappen } from "./money";
import { previewDraftPayouts } from "./payouts";
import { SKIP_LABELS, type PlanResult } from "./payoutPlan";
import { toEntryRow } from "./ledger";
import type { LedgerEntryRow, LedgerKind } from "./types";

/** Staff treasury reads: what is owed, per depositor, what the next run would do. All aggregates over the ledger. */

export type TreasuryTotals = {
  inWindow: number;
  available: number;
  drafted: number;
  approved: number;
  sent: number;
  paid: number;
  /** Depositors with a balance. */
  partners: number;
  /** Sales that left with nothing written (see unsettledSales). */
  unsettled: number;
  payoutCounts: Record<string, number>;
};

export async function treasuryTotals(conn: PayoutConn, now: Date): Promise<TreasuryTotals> {
  const [bal, pay, unsettled] = await Promise.all([
    partnerBalances(conn, now),
    conn.$queryRaw<{ status: string; total: string; n: number }[]>(Prisma.sql`
      SELECT "status", coalesce(sum("amountRappen"), 0)::text AS "total", count(*)::int AS "n" FROM "PartnerPayout" GROUP BY "status"`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS "n" FROM "WarehouseSaleAllocation" a
      JOIN "WarehouseUnit" u ON u."id" = a."unitId"
      WHERE a."status" = 'SHIPPED' AND coalesce(a."terms"->>'ownerKind', u."ownerKind") = 'PARTNER' AND a."terms"->>'returnedAt' IS NULL
        AND a."shippedAt" >= coalesce((SELECT "cursorAt" FROM "PartnerPayoutCursor" WHERE "name" = 'since'), 'infinity'::timestamp)
        AND a."updatedAt" <= now() - interval '2 minutes'
        AND NOT EXISTS (SELECT 1 FROM "PartnerLedgerEntry" e WHERE e."idempotencyKey" = 'sale:' || a."id" || ':SALE')`),
  ]);
  const sum = (key: "inWindow" | "available" | "drafted") => bal.reduce((t, b) => t + b[key], 0);
  const byStatus = (s: string) => toRappen(pay.find((p) => p.status === s)?.total ?? "0");
  return {
    inWindow: sum("inWindow"),
    available: sum("available"),
    drafted: sum("drafted"),
    approved: byStatus("APPROVED"),
    sent: byStatus("SENT"),
    paid: byStatus("PAID"),
    partners: bal.filter((b) => b.owed !== 0 || b.inPayment !== 0).length,
    unsettled: Number(unsettled[0]?.n ?? 0),
    payoutCounts: Object.fromEntries(pay.map((p) => [p.status, Number(p.n)])),
  };
}

export type BalanceSort = "name" | "owed" | "available" | "inWindow" | "drafted" | "inPayment" | "lastPayoutAt";
const SORTS: BalanceSort[] = ["name", "owed", "available", "inWindow", "drafted", "inPayment", "lastPayoutAt"];

/** Per-depositor balances, sorted and paginated (a few dozen depositors: sorted in memory after one aggregate query). */
export async function listPartnerBalances(
  conn: PayoutConn,
  now: Date,
  opts: { sort?: string | null; dir?: "asc" | "desc" | null; limit?: number; offset?: number; search?: string | null } = {}
): Promise<{ items: PartnerBalance[]; total: number }> {
  const sort = (SORTS.includes(opts.sort as BalanceSort) ? opts.sort : "owed") as BalanceSort;
  const dir = opts.dir === "asc" ? 1 : -1;
  const limit = Math.min(200, Math.max(1, opts.limit ?? 25));
  const offset = Math.max(0, opts.offset ?? 0);
  const needle = String(opts.search ?? "").trim().toLowerCase();
  let all = await partnerBalances(conn, now);
  if (needle) all = all.filter((b) => b.partnerName.toLowerCase().includes(needle) || b.partnerKey.toLowerCase().includes(needle));
  all.sort((a, b) => {
    const av = sort === "name" ? a.partnerName.toLowerCase() : sort === "lastPayoutAt" ? a.lastPayoutAt ?? "" : (a[sort] as number);
    const bv = sort === "name" ? b.partnerName.toLowerCase() : sort === "lastPayoutAt" ? b.lastPayoutAt ?? "" : (b[sort] as number);
    const c = av < bv ? -1 : av > bv ? 1 : 0;
    return (sort === "name" ? -dir : dir) * c || a.partnerName.localeCompare(b.partnerName);
  });
  return { items: all.slice(offset, offset + limit), total: all.length };
}

export type RunPreview = {
  cutoff: string;
  drafts: { partnerId: string; partnerName: string; amountRappen: number; entryCount: number; accountHolder: string; refreshesDraft: boolean }[];
  skipped: { partnerId: string; partnerName: string; reason: string; label: string; amountRappen: number; detail: string }[];
  totalRappen: number;
};

/** What a payout run now would do (nothing written). */
export async function runPreview(conn: PayoutConn, now: Date, opts: { ignoreFrequency?: boolean } = {}): Promise<RunPreview> {
  const plan: PlanResult = await previewDraftPayouts(conn, now, now, opts);
  const ids = [...new Set([...plan.drafts.map((d) => d.partnerId), ...plan.skipped.map((s) => s.partnerId)])];
  const names = ids.length
    ? await conn.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`SELECT "id", "name" FROM "Partner" WHERE "id" = ANY(${ids}::text[])`)
    : [];
  const name = (id: string) => names.find((n) => n.id === id)?.name ?? id;
  return {
    cutoff: now.toISOString(),
    drafts: plan.drafts.map((d) => ({ partnerId: d.partnerId, partnerName: name(d.partnerId), amountRappen: d.amountRappen, entryCount: d.entryIds.length, accountHolder: d.accountHolder, refreshesDraft: Boolean(d.refreshDraftId) })),
    skipped: plan.skipped.map((s) => ({ partnerId: s.partnerId, partnerName: name(s.partnerId), reason: s.reason, label: SKIP_LABELS[s.reason], amountRappen: s.amountRappen, detail: s.detail })),
    totalRappen: plan.drafts.reduce((t, d) => t + d.amountRappen, 0),
  };
}

/** One depositor's ledger, newest first (staff detail and partner sale lines share the shape). */
export async function listLedger(
  conn: PayoutConn,
  partnerId: string,
  opts: { limit?: number; offset?: number; kinds?: LedgerKind[] } = {}
): Promise<{ items: LedgerEntryRow[]; total: number }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const kinds = opts.kinds?.length ? Prisma.sql`AND e."kind" IN (${Prisma.join(opts.kinds)})` : Prisma.empty;
  const [rows, total] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT e.* FROM "PartnerLedgerEntry" e WHERE e."partnerId" = ${partnerId} ${kinds} ORDER BY e."createdAt" DESC, e."id" DESC LIMIT ${limit} OFFSET ${offset}`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS "n" FROM "PartnerLedgerEntry" e WHERE e."partnerId" = ${partnerId} ${kinds}`),
  ]);
  return { items: rows.map(toEntryRow), total: Number(total[0]?.n ?? 0) };
}

/** Manual adjustments, newest first, with their author (audit). */
export async function listAdjustments(conn: PayoutConn, opts: { limit?: number; offset?: number } = {}): Promise<{ items: { id: string; partnerId: string; partnerName: string; amountRappen: number; note: string | null; createdBy: string; createdAt: string }[]; total: number }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const [rows, total] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT e."id", e."partnerId", p."name" AS "partnerName", e."amountRappen", e."note", e."createdBy", e."createdAt"
      FROM "PartnerLedgerEntry" e JOIN "Partner" p ON p."id" = e."partnerId" WHERE e."kind" = 'ADJUSTMENT' ORDER BY e."createdAt" DESC, e."id" DESC LIMIT ${limit} OFFSET ${offset}`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS "n" FROM "PartnerLedgerEntry" WHERE "kind" = 'ADJUSTMENT'`),
  ]);
  return {
    items: rows.map((r) => ({ id: r.id, partnerId: r.partnerId, partnerName: r.partnerName, amountRappen: toRappen(r.amountRappen), note: r.note ?? null, createdBy: r.createdBy, createdAt: iso(r.createdAt) as string })),
    total: Number(total[0]?.n ?? 0),
  };
}

/** Partners that can be picked for an adjustment (every depositor with stock or ledger). */
export async function listAdjustablePartners(conn: PayoutConn): Promise<{ id: string; name: string }[]> {
  return conn.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`
    SELECT p."id", p."name" FROM "Partner" p WHERE p."active" = true AND (
      EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" a WHERE a."partnerId" = p."id") OR EXISTS (SELECT 1 FROM "PartnerLedgerEntry" e WHERE e."partnerId" = p."id"))
    ORDER BY p."name" LIMIT 500`);
}
