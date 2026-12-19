import { randomBytes, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { conflict, invalid, notFound } from "@/lib/warehouse/errors";
import { debtorFromEnv, type DebtorConfig } from "./config";
import { EARNING_SQL, iso, lockPartnerTx, ts, withTx, type PayoutConn, type PayoutDb, type PayoutTx } from "./db";
import { insertEntriesTx } from "./ledger";
import { maskIban } from "./iban";
import { toRappen } from "./money";
import { buildPain001, buildPayoutCsv, type CreditTransfer } from "./pain001";
import { formatStatementNumber, nextPayoutStatus, planDraftPayouts, type PlanPartnerInput, type PlanResult, type PlannedPayout, type PlanOptions, type SkipReason } from "./payoutPlan";
import { profileIssue } from "./profile";
import { nextBusinessDay, zurichYear } from "./schedule";
import type { PayoutAction } from "./payoutPlan";
import type { PayoutFrequency, PayoutStatus } from "./types";

/**
 * Payout run, database side. A payout is DRAFT (lines lock entries, nothing in the ledger yet), then APPROVED (a PAYOUT
 * entry takes the amount out of the balance), SENT (exported to the bank), PAID. FAILED / CANCELLED give the money back
 * (PAYOUT_REVERSAL) and free the lines. Every transition is one transaction under the depositor's lock.
 */

// ───────────── plan inputs ─────────────

async function partnerIdsWithLedger(conn: PayoutConn, only?: string[]): Promise<string[]> {
  const rows = await conn.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT p."id" FROM "Partner" p
    WHERE EXISTS (SELECT 1 FROM "PartnerLedgerEntry" e WHERE e."partnerId" = p."id")
      ${only ? Prisma.sql`AND p."id" = ANY(${only}::text[])` : Prisma.empty}
    ORDER BY p."name"`);
  return rows.map((r) => r.id);
}

/** Reads what the planner needs for these partners (read only). */
export async function gatherPlanInputs(conn: PayoutConn, cutoff: Date, partnerIds: string[]): Promise<PlanPartnerInput[]> {
  if (partnerIds.length === 0) return [];
  const [entries, profiles, agreements, last, drafts] = await Promise.all([
    // Entries in a DRAFT count as free (the draft is refreshed); those in an approved, sent or paid payout do not.
    conn.$queryRaw<{ partnerId: string; id: string; amountRappen: bigint; availableAt: Date }[]>(Prisma.sql`
      SELECT e."partnerId", e."id", e."amountRappen", e."availableAt" FROM "PartnerLedgerEntry" e
      WHERE e."partnerId" = ANY(${partnerIds}::text[]) AND e."kind" IN ${EARNING_SQL} AND e."availableAt" <= ${ts(cutoff)}
        AND NOT EXISTS (SELECT 1 FROM "PartnerPayoutLine" l JOIN "PartnerPayout" p ON p."id" = l."payoutId" WHERE l."ledgerEntryId" = e."id" AND p."status" <> 'DRAFT')
      ORDER BY e."availableAt", e."id"`),
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT "partnerId", "iban", "accountHolder", "bic", "verifiedAt", "pendingIban", "holdUntil" FROM "PartnerPayoutProfile" WHERE "partnerId" = ANY(${partnerIds}::text[])`),
    conn.$queryRaw<{ partnerId: string; minPayoutRappen: number; payoutFrequency: string }[]>(Prisma.sql`
      SELECT "partnerId", "minPayoutRappen", "payoutFrequency" FROM "WarehouseDepositAgreement" WHERE "status" = 'ACTIVE' AND "partnerId" = ANY(${partnerIds}::text[])`),
    conn.$queryRaw<{ partnerId: string; at: Date }[]>(Prisma.sql`
      SELECT "partnerId", max("createdAt") AS "at" FROM "PartnerPayout" WHERE "status" IN ('APPROVED', 'SENT', 'PAID') AND "partnerId" = ANY(${partnerIds}::text[]) GROUP BY "partnerId"`),
    conn.$queryRaw<{ partnerId: string; id: string }[]>(Prisma.sql`
      SELECT "partnerId", "id" FROM "PartnerPayout" WHERE "status" = 'DRAFT' AND "partnerId" = ANY(${partnerIds}::text[])`),
  ]);
  return partnerIds.map((partnerId): PlanPartnerInput => {
    const profile = profiles.find((p) => p.partnerId === partnerId);
    const agreement = agreements.find((a) => a.partnerId === partnerId);
    const lastAt = last.find((l) => l.partnerId === partnerId)?.at;
    return {
      partnerId,
      minPayoutRappen: agreement ? Number(agreement.minPayoutRappen) : null,
      payoutFrequency: agreement ? (agreement.payoutFrequency as PayoutFrequency) : null,
      profile: profile
        ? {
            iban: profile.iban,
            accountHolder: profile.accountHolder,
            bic: profile.bic ?? null,
            verifiedAt: profile.verifiedAt ? new Date(profile.verifiedAt) : null,
            pendingIban: profile.pendingIban ?? null,
            holdUntil: profile.holdUntil ? new Date(profile.holdUntil) : null,
          }
        : null,
      entries: entries.filter((e) => e.partnerId === partnerId).map((e) => ({ id: e.id, amountRappen: toRappen(e.amountRappen), availableAt: new Date(e.availableAt) })),
      lastPayoutAt: lastAt ? new Date(lastAt) : null,
      existingDraftId: drafts.find((d) => d.partnerId === partnerId)?.id ?? null,
    };
  });
}

/** What a run with this cutoff would do, writing nothing. */
export async function previewDraftPayouts(conn: PayoutConn, cutoff: Date, now: Date, opts: PlanOptions & { partnerIds?: string[] } = {}): Promise<PlanResult> {
  const ids = await partnerIdsWithLedger(conn, opts.partnerIds);
  return planDraftPayouts(await gatherPlanInputs(conn, cutoff, ids), cutoff, now, opts);
}

// ───────────── build ─────────────

async function nextStatementNumberTx(tx: PayoutTx, now: Date): Promise<string> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('partner-payout-number'))`);
  const year = zurichYear(now);
  const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT coalesce(max(substring("statementNumber" from 6)::int), 0)::int AS "n" FROM "PartnerPayout" WHERE "statementNumber" LIKE ${`${year}-%`}`);
  return formatStatementNumber(year, (rows[0]?.n ?? 0) + 1);
}

async function linesTotalTx(tx: PayoutTx, payoutId: string): Promise<{ total: number; count: number }> {
  const rows = await tx.$queryRaw<{ total: string; count: number }[]>(Prisma.sql`
    SELECT coalesce(sum(e."amountRappen"), 0)::text AS "total", count(*)::int AS "count"
    FROM "PartnerPayoutLine" l JOIN "PartnerLedgerEntry" e ON e."id" = l."ledgerEntryId" WHERE l."payoutId" = ${payoutId}`);
  return { total: toRappen(rows[0]?.total ?? "0"), count: Number(rows[0]?.count ?? 0) };
}

async function writeDraftTx(tx: PayoutTx, plan: PlannedPayout, actor: string, now: Date): Promise<{ id: string; statementNumber: string; refreshed: boolean }> {
  let id = plan.refreshDraftId;
  let statementNumber: string;
  if (id) {
    const cur = await tx.$queryRaw<{ statementNumber: string; status: string }[]>(Prisma.sql`SELECT "statementNumber", "status" FROM "PartnerPayout" WHERE "id" = ${id} FOR UPDATE`);
    if (!cur[0] || cur[0].status !== "DRAFT") throw conflict("CONFLICT", "Le brouillon a changé entre-temps : relancer le calcul.");
    statementNumber = cur[0].statementNumber;
    await tx.$executeRaw(Prisma.sql`DELETE FROM "PartnerPayoutLine" WHERE "payoutId" = ${id}`);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PartnerPayout" SET "amountRappen" = ${BigInt(plan.amountRappen)}, "periodEnd" = ${ts(plan.periodEnd)}, "ibanSnapshot" = ${plan.iban},
        "holderSnapshot" = ${plan.accountHolder}, "bicSnapshot" = ${plan.bic}, "updatedAt" = now() WHERE "id" = ${id}`);
  } else {
    id = randomUUID();
    statementNumber = await nextStatementNumberTx(tx, now);
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "PartnerPayout" ("id", "partnerId", "statementNumber", "periodEnd", "amountRappen", "status", "ibanSnapshot", "holderSnapshot", "bicSnapshot", "createdBy")
      VALUES (${id}, ${plan.partnerId}, ${statementNumber}, ${ts(plan.periodEnd)}, ${BigInt(plan.amountRappen)}, 'DRAFT', ${plan.iban}, ${plan.accountHolder}, ${plan.bic}, ${actor})`);
  }
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "PartnerPayoutLine" ("id", "payoutId", "ledgerEntryId")
    SELECT gen_random_uuid()::text, ${id}, x FROM unnest(${plan.entryIds}::text[]) AS x`);
  const check = await linesTotalTx(tx, id);
  if (check.total !== plan.amountRappen || check.count !== plan.entryIds.length) {
    throw conflict("CONFLICT", "Le total des lignes ne correspond pas au montant prévu : rien n'a été écrit, relancer le calcul.");
  }
  return { id, statementNumber, refreshed: Boolean(plan.refreshDraftId) };
}

async function releaseLinesTx(tx: PayoutTx, payoutId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ ledgerEntryId: string }[]>(Prisma.sql`DELETE FROM "PartnerPayoutLine" WHERE "payoutId" = ${payoutId} RETURNING "ledgerEntryId"`);
  return rows.map((r) => r.ledgerEntryId);
}

export type BuildReport = {
  created: { id: string; partnerId: string; statementNumber: string; amountRappen: number; refreshed: boolean }[];
  cancelled: { id: string; partnerId: string; reason: SkipReason }[];
  skipped: PlanResult["skipped"];
};

/**
 * The payout run: one DRAFT per depositor whose payable balance reaches his minimum, whose bank details are validated
 * and not on hold, and who is due in his payout frequency. A depositor's draft already there is refreshed in place.
 */
export async function buildDraftPayouts(db: PayoutDb, input: { cutoff: Date; now: Date; actor: string; partnerIds?: string[]; ignoreFrequency?: boolean }): Promise<BuildReport> {
  const report: BuildReport = { created: [], cancelled: [], skipped: [] };
  const ids = await partnerIdsWithLedger(db, input.partnerIds);
  for (const partnerId of ids) {
    await withTx(db, async (tx) => {
      await lockPartnerTx(tx, partnerId);
      const plan = planDraftPayouts(await gatherPlanInputs(tx, input.cutoff, [partnerId]), input.cutoff, input.now, { ignoreFrequency: input.ignoreFrequency });
      report.skipped.push(...plan.skipped);
      for (const drop of plan.dropDraftIds) {
        await releaseLinesTx(tx, drop.id);
        await tx.$executeRaw(Prisma.sql`UPDATE "PartnerPayout" SET "status" = 'CANCELLED', "failureReason" = ${`Brouillon abandonné : ${drop.reason}`}, "updatedAt" = now() WHERE "id" = ${drop.id} AND "status" = 'DRAFT'`);
        report.cancelled.push({ id: drop.id, partnerId, reason: drop.reason });
      }
      for (const draft of plan.drafts) {
        const w = await writeDraftTx(tx, draft, input.actor, input.now);
        report.created.push({ id: w.id, partnerId, statementNumber: w.statementNumber, amountRappen: draft.amountRappen, refreshed: w.refreshed });
      }
    });
  }
  return report;
}

// ───────────── transitions ─────────────

type PayoutLock = { id: string; partnerId: string; statementNumber: string; status: PayoutStatus; amountRappen: number };

async function lockPayoutTx(tx: PayoutTx, payoutId: string): Promise<PayoutLock> {
  const rows = await tx.$queryRaw<any[]>(Prisma.sql`SELECT "id", "partnerId", "statementNumber", "status", "amountRappen" FROM "PartnerPayout" WHERE "id" = ${payoutId} FOR UPDATE`);
  if (!rows[0]) throw notFound("Versement");
  const p = rows[0];
  return { id: p.id, partnerId: p.partnerId, statementNumber: p.statementNumber, status: p.status, amountRappen: toRappen(p.amountRappen) };
}

function assertTransition(p: PayoutLock, action: PayoutAction): PayoutStatus {
  const next = nextPayoutStatus(p.status, action);
  if (!next) throw conflict("CONFLICT", `Versement ${p.statementNumber} : action impossible depuis l'état ${p.status}.`, { status: p.status, action });
  return next;
}

const payoutEntry = (p: PayoutLock, kind: "PAYOUT" | "PAYOUT_REVERSAL", amount: number, actor: string, now: Date, key: string, note: string, extra: Record<string, unknown> | null = null) => ({
  partnerId: p.partnerId,
  kind,
  amountRappen: amount,
  currency: "CHF" as const,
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
  termsSnapshot: extra,
  relatedEntryId: null,
  occurredAt: now,
  availableAt: now,
  idempotencyKey: key,
  createdBy: actor,
  note,
});

/** DRAFT → APPROVED. Re-checks the bank details and that no return arrived since the draft; writes the PAYOUT entry. */
export async function approvePayout(db: PayoutDb, payoutId: string, input: { actor: string; now: Date }): Promise<{ id: string; statementNumber: string; status: PayoutStatus }> {
  return withTx(db, async (tx) => {
    const p = await lockPayoutTx(tx, payoutId);
    await lockPartnerTx(tx, p.partnerId);
    if (p.status === "APPROVED") return { id: p.id, statementNumber: p.statementNumber, status: p.status }; // a repeated click
    const next = assertTransition(p, "APPROVE");
    const prof = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT "iban", "accountHolder", "bic", "verifiedAt", "pendingIban", "holdUntil" FROM "PartnerPayoutProfile" WHERE "partnerId" = ${p.partnerId}`);
    const issue = profileIssue(
      prof[0] ? { iban: prof[0].iban, accountHolder: prof[0].accountHolder, bic: prof[0].bic ?? null, verifiedAt: prof[0].verifiedAt ? new Date(prof[0].verifiedAt) : null, pendingIban: prof[0].pendingIban ?? null, holdUntil: prof[0].holdUntil ? new Date(prof[0].holdUntil) : null } : null,
      input.now
    );
    if (issue) throw conflict("CONFLICT", `Coordonnées bancaires non utilisables (${issue}) : le brouillon ne peut pas être approuvé.`, { reason: issue });
    const lines = await linesTotalTx(tx, p.id);
    if (lines.total !== p.amountRappen || lines.count === 0) throw conflict("CONFLICT", "Le total des lignes ne correspond plus au montant : recalculer le brouillon.");
    const stale = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS "n" FROM "PartnerLedgerEntry" r
      WHERE r."partnerId" = ${p.partnerId} AND r."kind" = 'RETURN_REVERSAL'
        AND NOT EXISTS (SELECT 1 FROM "PartnerPayoutLine" l WHERE l."ledgerEntryId" = r."id")
        AND r."saleAllocationId" IN (SELECT e."saleAllocationId" FROM "PartnerPayoutLine" pl JOIN "PartnerLedgerEntry" e ON e."id" = pl."ledgerEntryId"
                                     WHERE pl."payoutId" = ${p.id} AND e."saleAllocationId" IS NOT NULL)`);
    if ((stale[0]?.n ?? 0) > 0) throw conflict("CONFLICT", "Un retour est arrivé depuis le calcul du brouillon : recalculer avant d'approuver.", { reason: "STALE_DRAFT" });
    const fresh = prof[0];
    await insertEntriesTx(tx, [payoutEntry(p, "PAYOUT", -p.amountRappen, input.actor, input.now, `payout:${p.id}:approve`, `Versement ${p.statementNumber}`)]);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PartnerPayout" SET "status" = ${next}, "approvedBy" = ${input.actor}, "approvedAt" = ${ts(input.now)}, "ibanSnapshot" = ${String(fresh.iban)},
        "holderSnapshot" = ${String(fresh.accountHolder)}, "bicSnapshot" = ${fresh.bic ?? null}, "updatedAt" = now() WHERE "id" = ${p.id}`);
    return { id: p.id, statementNumber: p.statementNumber, status: next };
  });
}

/** Approves several drafts; one failing does not stop the others. */
export async function approvePayouts(db: PayoutDb, ids: string[], input: { actor: string; now: Date }): Promise<{ id: string; ok: boolean; error?: string }[]> {
  const out: { id: string; ok: boolean; error?: string }[] = [];
  for (const id of [...new Set(ids)].slice(0, 200)) {
    try {
      await approvePayout(db, id, input);
      out.push({ id, ok: true });
    } catch (err) {
      out.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

export type ExportResult = { msgId: string; executionDate: string; nbOfTxs: number; ctrlSum: string; xml: string; csv: string; statementNumbers: string[] };

/** Builds the pain.001 file and the CSV of approved payouts and marks them SENT. A file that cannot be built marks nothing. */
export async function exportPayouts(
  db: PayoutDb,
  ids: string[],
  input: { actor: string; now: Date; debtor?: Partial<DebtorConfig>; executionDate?: string }
): Promise<ExportResult> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw invalid("Aucun versement choisi.");
  if (unique.length > 500) throw invalid("Trop de versements dans un seul fichier (500 au plus).");
  const debtor = { ...debtorFromEnv(), ...(input.debtor ?? {}) } as DebtorConfig;
  return withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT p."id", p."partnerId", p."statementNumber", p."status", p."amountRappen", p."ibanSnapshot", p."holderSnapshot", p."bicSnapshot",
             f."addressLine1", f."addressLine2", f."postalCode", f."city", f."country"
      FROM "PartnerPayout" p LEFT JOIN "PartnerPayoutProfile" f ON f."partnerId" = p."partnerId"
      WHERE p."id" IN (${Prisma.join(unique)}) ORDER BY p."statementNumber" FOR UPDATE OF p`);
    if (rows.length !== unique.length) throw notFound("Versement");
    for (const r of rows) {
      const lock: PayoutLock = { id: r.id, partnerId: r.partnerId, statementNumber: r.statementNumber, status: r.status, amountRappen: toRappen(r.amountRappen) };
      assertTransition(lock, "EXPORT");
    }
    const transfers: CreditTransfer[] = rows.map((r) => ({
      statementNumber: r.statementNumber,
      amountRappen: toRappen(r.amountRappen),
      creditorName: r.holderSnapshot,
      iban: r.ibanSnapshot,
      bic: r.bicSnapshot ?? null,
      street: [r.addressLine1, r.addressLine2].filter(Boolean).join(", ") || null,
      postCode: r.postalCode ?? null,
      city: r.city ?? null,
      country: r.country ?? null,
    }));
    const executionDate = input.executionDate ?? nextBusinessDay(input.now);
    const stamp = input.now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const msgId = `RL-${stamp}-${randomBytes(2).toString("hex").toUpperCase()}`;
    const pain = buildPain001({ msgId, createdAt: input.now, executionDate, debtor, transfers });
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PartnerPayout" SET "status" = 'SENT', "sentAt" = coalesce("sentAt", ${ts(input.now)}), "exportRef" = ${msgId}, "updatedAt" = now()
      WHERE "id" IN (${Prisma.join(unique)}) AND "status" IN ('APPROVED', 'SENT')`);
    return { msgId, executionDate, nbOfTxs: pain.nbOfTxs, ctrlSum: pain.ctrlSum, xml: pain.xml, csv: buildPayoutCsv(transfers, executionDate), statementNumbers: transfers.map((t) => t.statementNumber) };
  });
}

/** SENT (or APPROVED, paid by hand) → PAID, with the bank's reference. */
export type MarkPaidResult = { id: string; status: PayoutStatus; partnerId: string; statementNumber: string; amountRappen: number; moved: boolean };

/** SENT (or APPROVED, paid by hand) → PAID, with the bank's reference. `moved` is false when it already was PAID (a repeated click). */
export async function markPaid(db: PayoutDb, payoutId: string, input: { actor: string; now: Date; bankReference: string }): Promise<MarkPaidResult> {
  const ref = String(input.bankReference ?? "").replace(/\s+/g, " ").trim();
  if (ref.length < 3) throw invalid("Référence bancaire requise.");
  return withTx(db, async (tx) => {
    const p = await lockPayoutTx(tx, payoutId);
    const base = { id: p.id, partnerId: p.partnerId, statementNumber: p.statementNumber, amountRappen: p.amountRappen };
    if (p.status === "PAID") return { ...base, status: p.status, moved: false };
    const next = assertTransition(p, "MARK_PAID");
    await tx.$executeRaw(Prisma.sql`UPDATE "PartnerPayout" SET "status" = ${next}, "bankReference" = ${ref.slice(0, 140)}, "paidAt" = ${ts(input.now)}, "updatedAt" = now() WHERE "id" = ${p.id}`);
    return { ...base, status: next, moved: true };
  });
}

async function giveBackTx(tx: PayoutTx, p: PayoutLock, status: "FAILED" | "CANCELLED", reason: string, actor: string, now: Date): Promise<void> {
  const released = await releaseLinesTx(tx, p.id);
  // The PAYOUT entry written at approval is cancelled by an equal entry: the entries released above are payable again.
  await insertEntriesTx(tx, [
    payoutEntry(p, "PAYOUT_REVERSAL", p.amountRappen, actor, now, `payout:${p.id}:reverse`, `Versement ${p.statementNumber} ${status === "FAILED" ? "échoué" : "annulé"} : ${reason}`, { releasedEntryIds: released, status }),
  ]);
  await tx.$executeRaw(Prisma.sql`
    UPDATE "PartnerPayout" SET "status" = ${status}, "failureReason" = ${reason.slice(0, 500)}, "failedAt" = ${ts(now)}, "updatedAt" = now() WHERE "id" = ${p.id}`);
}

/** The bank refused or returned the transfer: the money is back in the depositor's payable balance. */
export async function markFailed(db: PayoutDb, payoutId: string, input: { actor: string; now: Date; reason: string }): Promise<{ id: string; status: PayoutStatus }> {
  const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 3) throw invalid("Motif de l'échec requis.");
  return withTx(db, async (tx) => {
    const p = await lockPayoutTx(tx, payoutId);
    await lockPartnerTx(tx, p.partnerId);
    if (p.status === "FAILED") return { id: p.id, status: p.status };
    assertTransition(p, "MARK_FAILED");
    await giveBackTx(tx, p, "FAILED", reason, input.actor, input.now);
    return { id: p.id, status: "FAILED" as PayoutStatus };
  });
}

/** A draft is dropped (nothing was written to the ledger); an approved payout not yet exported is given back. */
export async function cancelPayout(db: PayoutDb, payoutId: string, input: { actor: string; now: Date; reason: string }): Promise<{ id: string; status: PayoutStatus }> {
  const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 3) throw invalid("Motif requis pour annuler.");
  return withTx(db, async (tx) => {
    const p = await lockPayoutTx(tx, payoutId);
    await lockPartnerTx(tx, p.partnerId);
    if (p.status === "CANCELLED") return { id: p.id, status: p.status };
    assertTransition(p, "CANCEL");
    if (p.status === "DRAFT") {
      await releaseLinesTx(tx, p.id);
      await tx.$executeRaw(Prisma.sql`UPDATE "PartnerPayout" SET "status" = 'CANCELLED', "failureReason" = ${reason.slice(0, 500)}, "failedAt" = ${ts(input.now)}, "updatedAt" = now() WHERE "id" = ${p.id}`);
    } else {
      await giveBackTx(tx, p, "CANCELLED", reason, input.actor, input.now);
    }
    return { id: p.id, status: "CANCELLED" as PayoutStatus };
  });
}

// ───────────── reads ─────────────

export type PayoutRow = {
  id: string;
  partnerId: string;
  partnerName: string;
  statementNumber: string;
  status: PayoutStatus;
  amountRappen: number;
  periodEnd: string;
  ibanMasked: string;
  accountHolder: string;
  bankReference: string | null;
  exportRef: string | null;
  failureReason: string | null;
  createdAt: string;
  approvedAt: string | null;
  sentAt: string | null;
  paidAt: string | null;
  lineCount: number;
};

export function toPayoutRow(r: any): PayoutRow {
  return {
    id: r.id,
    partnerId: r.partnerId,
    partnerName: r.partnerName ?? "",
    statementNumber: r.statementNumber,
    status: r.status,
    amountRappen: toRappen(r.amountRappen),
    periodEnd: iso(r.periodEnd) as string,
    ibanMasked: maskIban(r.ibanSnapshot),
    accountHolder: r.holderSnapshot,
    bankReference: r.bankReference ?? null,
    exportRef: r.exportRef ?? null,
    failureReason: r.failureReason ?? null,
    createdAt: iso(r.createdAt) as string,
    approvedAt: iso(r.approvedAt),
    sentAt: iso(r.sentAt),
    paidAt: iso(r.paidAt),
    lineCount: Number(r.lineCount ?? 0),
  };
}

export async function listPayouts(conn: PayoutConn, opts: { status?: PayoutStatus | null; partnerId?: string | null; limit?: number; offset?: number } = {}): Promise<{ items: PayoutRow[]; total: number }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const where = Prisma.sql`WHERE true ${opts.status ? Prisma.sql`AND p."status" = ${opts.status}` : Prisma.empty} ${opts.partnerId ? Prisma.sql`AND p."partnerId" = ${opts.partnerId}` : Prisma.empty}`;
  const [rows, total] = await Promise.all([
    conn.$queryRaw<any[]>(Prisma.sql`
      SELECT p.*, pa."name" AS "partnerName", (SELECT count(*)::int FROM "PartnerPayoutLine" l WHERE l."payoutId" = p."id") AS "lineCount"
      FROM "PartnerPayout" p JOIN "Partner" pa ON pa."id" = p."partnerId" ${where}
      ORDER BY p."createdAt" DESC, p."id" DESC LIMIT ${limit} OFFSET ${offset}`),
    conn.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS "n" FROM "PartnerPayout" p ${where}`),
  ]);
  return { items: rows.map(toPayoutRow), total: Number(total[0]?.n ?? 0) };
}
