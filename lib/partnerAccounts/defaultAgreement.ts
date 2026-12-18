import type { AccountsDb } from "./types";

/**
 * The deposit agreement a new depositor starts with. Without an ACTIVE agreement the warehouse refuses to sell his
 * pairs (PARTNER_NO_AGREEMENT) and to receive his batches, so accepting an application or a self sign-up writes
 * version 1 at once, with the owner defaults of 2026-12-10: sale allowed, he types his own public prices, 10 %
 * commission (NULL = the default of lib/partnerPayouts), paid every two weeks, 14 days for returns, CHF 50 minimum.
 * Staff adjusts it afterwards on /warehouse/partners/{id} (a new version, the history is kept).
 */

export const DEFAULT_AGREEMENT_NOTE = "Accord créé automatiquement à l'ouverture du compte, avec les conditions par défaut : à vérifier et ajuster.";

export function defaultAgreementData(partnerId: string, now: Date): Record<string, unknown> {
  return {
    partnerId,
    version: 1,
    status: "ACTIVE",
    saleAllowed: true,
    channels: [],
    pricingMode: "MANUAL",
    pricingFactor: null,
    pricingBasisIs: "PUBLIC_PRICE",
    commissionRate: null,
    fixedFee: null,
    currency: "CHF",
    validFrom: now,
    validTo: null,
    notes: DEFAULT_AGREEMENT_NOTE,
    commissionMinRappen: 0,
    handlingFeeRappen: 0,
    returnWindowDays: 14,
    minPayoutRappen: 5000,
    payoutFrequency: "BIWEEKLY",
    refundFeesOnReturn: false,
    priceBasis: "INC_VAT",
    commissionVatRateBp: 0,
  };
}

/** Version 1, ACTIVE, for a partner that has no agreement yet (a partner created with one keeps it). */
export async function createDefaultAgreement(tx: AccountsDb, partnerId: string, now: Date): Promise<{ id: string } | null> {
  const existing = await tx.warehouseDepositAgreement.findFirst({ where: { partnerId }, select: { id: true } });
  if (existing) return null;
  const row = await tx.warehouseDepositAgreement.create({ data: defaultAgreementData(partnerId, now), select: { id: true } });
  return { id: String(row.id) };
}
