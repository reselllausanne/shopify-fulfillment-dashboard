import { conflict, forbidden } from "./errors";
import { hashIp } from "./identity";
import type { AccountsDb, RequestMeta, SessionUser } from "./types";

/**
 * Deposit agreement acceptance. The agreement itself belongs to the warehouse module (WarehouseDepositAgreement,
 * read only here: nothing in it is changed or required to change). The OWNER of a partner must accept the ACTIVE
 * version before the portal opens; a new ACTIVE version asks again. A partner with no ACTIVE agreement has
 * nothing to accept.
 */

export type AgreementSummary = {
  id: string;
  version: number;
  saleAllowed: boolean;
  channels: string[];
  pricingMode: string;
  pricingFactor: string | null;
  pricingBasisIs: string;
  commissionRate: string | null;
  fixedFee: string | null;
  currency: string;
  validFrom: string | null;
  validTo: string | null;
  notes: string | null;
  /** Payout terms (defaults when the row predates them: every two weeks, 14 days, CHF 50, no handling fee). */
  payoutFrequency: string;
  returnWindowDays: number;
  minPayoutRappen: number;
  handlingFeeRappen: number;
};

export type TermsStatus = {
  pending: boolean;
  agreement: AgreementSummary | null;
  acceptedAt: string | null;
};

const dec = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown): string | null => (value ? new Date(value as string | Date).toISOString() : null);

function summarize(row: Record<string, any>): AgreementSummary {
  return {
    id: String(row.id),
    version: Number(row.version),
    saleAllowed: Boolean(row.saleAllowed),
    channels: Array.isArray(row.channels) ? row.channels.map(String) : [],
    pricingMode: String(row.pricingMode ?? "MANUAL"),
    pricingFactor: dec(row.pricingFactor),
    pricingBasisIs: String(row.pricingBasisIs ?? "UNCONFIRMED"),
    commissionRate: dec(row.commissionRate),
    fixedFee: dec(row.fixedFee),
    currency: String(row.currency ?? "CHF"),
    validFrom: iso(row.validFrom),
    validTo: iso(row.validTo),
    notes: row.notes ? String(row.notes) : null,
    payoutFrequency: String(row.payoutFrequency ?? "BIWEEKLY"),
    returnWindowDays: Number(row.returnWindowDays ?? 14),
    minPayoutRappen: Number(row.minPayoutRappen ?? 5000),
    handlingFeeRappen: Number(row.handlingFeeRappen ?? 0),
  };
}

const AGREEMENT_SELECT = {
  id: true,
  version: true,
  saleAllowed: true,
  channels: true,
  pricingMode: true,
  pricingFactor: true,
  pricingBasisIs: true,
  commissionRate: true,
  fixedFee: true,
  currency: true,
  validFrom: true,
  validTo: true,
  notes: true,
  payoutFrequency: true,
  returnWindowDays: true,
  minPayoutRappen: true,
  handlingFeeRappen: true,
} as const;

export async function getTermsStatus(db: AccountsDb, partnerId: string): Promise<TermsStatus> {
  let row: Record<string, any> | null = null;
  try {
    row = await db.warehouseDepositAgreement.findFirst({
      where: { partnerId, status: "ACTIVE" },
      orderBy: { version: "desc" },
      select: AGREEMENT_SELECT,
    });
  } catch (err) {
    // The warehouse tables may not exist on this database yet: no agreement, nothing to accept.
    console.warn("[partner-accounts] agreement lookup failed, terms gate skipped:", (err as Error)?.message ?? err);
    return { pending: false, agreement: null, acceptedAt: null };
  }
  if (!row) return { pending: false, agreement: null, acceptedAt: null };
  const agreement = summarize(row);
  const accepted = await db.partnerAgreementAcceptance.findUnique({
    where: { partnerId_agreementId: { partnerId, agreementId: agreement.id } },
    select: { acceptedAt: true },
  });
  return { pending: !accepted, agreement, acceptedAt: accepted ? iso(accepted.acceptedAt) : null };
}

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === "P2002";

/** OWNER only. `agreementId` is the version the person saw: if the ACTIVE one changed meanwhile, nothing is recorded. */
export async function acceptTerms(
  db: AccountsDb,
  actor: SessionUser,
  input: { agreementId?: unknown; meta: RequestMeta },
  now: Date = new Date()
): Promise<TermsStatus> {
  if (actor.userRole !== "OWNER") throw forbidden("Seul le propriétaire du compte peut accepter les conditions.");
  const status = await getTermsStatus(db, actor.partnerId);
  if (!status.agreement) throw conflict("Aucun accord de dépôt actif à accepter.", "NO_ACTIVE_AGREEMENT");
  if (typeof input.agreementId === "string" && input.agreementId !== status.agreement.id) {
    throw conflict("Les conditions ont changé. Rechargez la page pour les relire.", "TERMS_CHANGED");
  }
  if (!status.pending) return status;
  try {
    await db.partnerAgreementAcceptance.create({
      data: {
        partnerId: actor.partnerId,
        agreementId: status.agreement.id,
        version: status.agreement.version,
        userId: actor.userId,
        acceptedAt: now,
        ipHash: hashIp(input.meta.ip),
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err; // accepted by another click a moment ago: same result
  }
  return { pending: false, agreement: status.agreement, acceptedAt: now.toISOString() };
}
