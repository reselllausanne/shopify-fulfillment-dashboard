import { DEFAULT_FREQUENCY, DEFAULT_MIN_PAYOUT_RAPPEN } from "./config";
import { checkIban } from "./iban";
import { formatChf, sumRappen } from "./money";
import { isDue, nextPeriodStart } from "./schedule";
import type { PayoutFrequency, PayoutStatus } from "./types";

/**
 * Payout run, pure part: from what the database says (unpaid entries, bank details, last payout), decide who gets a
 * draft payout and which entries it holds. The database adapter (payouts.ts) gathers the inputs and writes the plan.
 */

export type ProfileState = {
  iban: string;
  accountHolder: string;
  bic: string | null;
  verifiedAt: Date | null;
  pendingIban: string | null;
  holdUntil: Date | null;
};

export type PlanPartnerInput = {
  partnerId: string;
  /** Terms of the agreement in force today; null = the owner defaults. */
  minPayoutRappen: number | null;
  payoutFrequency: PayoutFrequency | null;
  profile: ProfileState | null;
  /** Entries not yet in a payout (earning kinds). Those not payable yet are kept out by the cutoff. */
  entries: { id: string; amountRappen: number; availableAt: Date }[];
  /** Creation time of the latest APPROVED / SENT / PAID payout (a DRAFT is refreshed, a FAILED / CANCELLED one never happened). */
  lastPayoutAt: Date | null;
  /** The DRAFT payout this run refreshes, if any. */
  existingDraftId: string | null;
};

export type SkipReason = "NO_ELIGIBLE" | "BELOW_MINIMUM" | "NOT_DUE" | "NO_PROFILE" | "UNVERIFIED" | "IBAN_PENDING" | "IBAN_HOLD" | "IBAN_INVALID";

export const SKIP_LABELS: Record<SkipReason, string> = {
  NO_ELIGIBLE: "Rien de payable",
  BELOW_MINIMUM: "Sous le minimum de versement",
  NOT_DUE: "Déjà versé sur la période",
  NO_PROFILE: "Pas de coordonnées bancaires",
  UNVERIFIED: "Coordonnées bancaires non validées",
  IBAN_PENDING: "Changement d'IBAN à valider",
  IBAN_HOLD: "IBAN en attente de 48 h",
  IBAN_INVALID: "IBAN invalide",
};

export type PlannedPayout = {
  partnerId: string;
  amountRappen: number;
  entryIds: string[];
  periodEnd: Date;
  iban: string;
  accountHolder: string;
  bic: string | null;
  /** Refresh this DRAFT in place instead of creating another. */
  refreshDraftId: string | null;
};

export type PlanResult = {
  drafts: PlannedPayout[];
  skipped: { partnerId: string; reason: SkipReason; amountRappen: number; detail: string }[];
  /** DRAFT payouts that no longer hold (below the minimum, bank details changed...): to cancel. */
  dropDraftIds: { id: string; reason: SkipReason }[];
};

export type PlanOptions = {
  /** Pay whoever is above the minimum, whatever the frequency (a manual extra run). */
  ignoreFrequency?: boolean;
};

export function planDraftPayouts(inputs: PlanPartnerInput[], cutoff: Date, asOf: Date, opts: PlanOptions = {}): PlanResult {
  const result: PlanResult = { drafts: [], skipped: [], dropDraftIds: [] };
  for (const p of inputs) {
    const eligible = p.entries.filter((e) => e.availableAt.getTime() <= cutoff.getTime());
    const amount = sumRappen(eligible.map((e) => e.amountRappen));
    const skip = (reason: SkipReason, detail = SKIP_LABELS[reason]) => {
      if (reason !== "NO_ELIGIBLE" || p.existingDraftId) result.skipped.push({ partnerId: p.partnerId, reason, amountRappen: amount, detail });
      if (p.existingDraftId) result.dropDraftIds.push({ id: p.existingDraftId, reason });
    };

    if (eligible.length === 0) {
      skip("NO_ELIGIBLE");
      continue;
    }
    const min = p.minPayoutRappen ?? DEFAULT_MIN_PAYOUT_RAPPEN;
    if (amount <= 0 || amount < min) {
      skip("BELOW_MINIMUM", `${SKIP_LABELS.BELOW_MINIMUM} (solde payable CHF ${formatChf(amount)}, minimum CHF ${formatChf(min)}).`);
      continue;
    }
    const frequency = p.payoutFrequency ?? DEFAULT_FREQUENCY;
    if (!opts.ignoreFrequency && !isDue(frequency, p.lastPayoutAt, asOf)) {
      // A draft of this very period stays; only a payout already made closes the period.
      skip("NOT_DUE", `${SKIP_LABELS.NOT_DUE} (prochain passage ${nextPeriodStart(frequency, asOf).toISOString().slice(0, 10)}).`);
      continue;
    }
    const profile = p.profile;
    if (!profile || !profile.iban) {
      skip("NO_PROFILE");
      continue;
    }
    if (profile.pendingIban) {
      skip("IBAN_PENDING");
      continue;
    }
    if (profile.holdUntil && profile.holdUntil.getTime() > asOf.getTime()) {
      skip("IBAN_HOLD");
      continue;
    }
    if (!profile.verifiedAt) {
      skip("UNVERIFIED");
      continue;
    }
    const check = checkIban(profile.iban);
    if (!check.ok) {
      skip("IBAN_INVALID", check.error);
      continue;
    }
    result.drafts.push({
      partnerId: p.partnerId,
      amountRappen: amount,
      entryIds: eligible.map((e) => e.id),
      periodEnd: cutoff,
      iban: check.iban,
      accountHolder: profile.accountHolder,
      bic: profile.bic,
      refreshDraftId: p.existingDraftId,
    });
  }
  return result;
}

// ───────────── payout state machine ─────────────

export type PayoutAction = "APPROVE" | "EXPORT" | "MARK_PAID" | "MARK_FAILED" | "CANCEL";

const TRANSITIONS: Record<PayoutAction, Partial<Record<PayoutStatus, PayoutStatus>>> = {
  APPROVE: { DRAFT: "APPROVED" },
  // Exporting a payout already sent is allowed (the file got lost): the status does not move back.
  EXPORT: { APPROVED: "SENT", SENT: "SENT" },
  MARK_PAID: { SENT: "PAID", APPROVED: "PAID" },
  MARK_FAILED: { SENT: "FAILED", APPROVED: "FAILED" },
  CANCEL: { DRAFT: "CANCELLED", APPROVED: "CANCELLED" },
};

/** The status after an action, or null when the action is not allowed from that status. */
export function nextPayoutStatus(from: PayoutStatus, action: PayoutAction): PayoutStatus | null {
  return TRANSITIONS[action][from] ?? null;
}

/** Statuses whose ledger effect is a PAYOUT entry (the money left the balance). */
export const COMMITTED_STATUSES: readonly PayoutStatus[] = ["APPROVED", "SENT", "PAID"];

/** 2026-000123: the year (Zurich) and a sequence number that restarts each year. */
export function formatStatementNumber(year: number, sequence: number): string {
  return `${year}-${String(sequence).padStart(6, "0")}`;
}
