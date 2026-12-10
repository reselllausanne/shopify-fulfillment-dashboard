import type { PartnerBalance } from "@/lib/partnerPayouts/balances";
import type { BuildReport, PayoutRow } from "@/lib/partnerPayouts/payouts";
import type { ProfileView } from "@/lib/partnerPayouts/profileDb";
import type { UnsettledSale } from "@/lib/partnerPayouts/settlement";
import type { RunPreview, TreasuryTotals } from "@/lib/partnerPayouts/treasury";
import type { AgreementTerms, PayoutStatus } from "@/lib/partnerPayouts/types";

export type { AgreementTerms, BuildReport, PartnerBalance, PayoutRow, PayoutStatus, ProfileView, RunPreview, TreasuryTotals, UnsettledSale };

export type Summary = {
  totals: TreasuryTotals;
  agreementDefaults: { commissionPercent: number; frequency: string; returnWindowDays: number; minPayoutRappen: number };
  exportConfigured: boolean;
};

export type PartnerDetail = {
  balance: PartnerBalance | null;
  profile: ProfileView & { iban: string | null; pendingIban: string | null };
  agreement: AgreementTerms | null;
};

export const STATUS_LABEL: Record<PayoutStatus, string> = {
  DRAFT: "Brouillon",
  APPROVED: "Approuvé",
  SENT: "Envoyé à la banque",
  PAID: "Payé",
  FAILED: "Échoué",
  CANCELLED: "Annulé",
};

export const STATUS_TONE: Record<PayoutStatus, "slate" | "blue" | "amber" | "green" | "red"> = {
  DRAFT: "slate",
  APPROVED: "blue",
  SENT: "amber",
  PAID: "green",
  FAILED: "red",
  CANCELLED: "slate",
};

export const PROFILE_LABEL: Record<string, { label: string; tone: "slate" | "amber" | "green" | "red" }> = {
  NONE: { label: "Aucune coordonnée", tone: "red" },
  UNVERIFIED: { label: "À valider", tone: "amber" },
  VERIFIED: { label: "Validées", tone: "green" },
  CHANGE_ON_HOLD: { label: "Changement en attente (48 h)", tone: "amber" },
  CHANGE_TO_VALIDATE: { label: "Changement à valider", tone: "amber" },
};
