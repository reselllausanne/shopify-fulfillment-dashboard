import { CURRENCY, DEFAULT_COMMISSION_BP, DEFAULT_FREQUENCY, DEFAULT_MIN_PAYOUT_RAPPEN, DEFAULT_RETURN_WINDOW_DAYS } from "./config";
import { decimalToRappen, fractionToBp } from "./money";
import type { AgreementTerms, PayoutFrequency, PriceBasis, SaleFacts } from "./types";

/**
 * From database rows to the engine's inputs. PURE (rows in, facts out), so the reading of a reservation and of an
 * agreement is tested without a database.
 */

export type AllocationRow = {
  id: string;
  unitId: string;
  channel: string;
  orderRef: string;
  status: "ACTIVE" | "RELEASED" | "SHIPPED";
  terms: Record<string, any> | null;
  shippedAt: Date | string | null;
  ownerKind: string | null;
  ownerPartnerId: string | null;
  labelCode: string | null;
  itemName: string | null;
  itemBrand: string | null;
  sizeLabel: string | null;
};

const asDate = (v: Date | string | null | undefined): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * The sale of a depositor's pair, as frozen when the pair was reserved (`terms` of the allocation). Null when the
 * pair is not a depositor's or has not left. The owner at reservation time wins over the unit's current owner.
 */
export function saleFactsFromAllocation(row: AllocationRow, override?: { salePriceRappen: number }): SaleFacts | null {
  const frozen = row.terms ?? {};
  const ownerKind = String(frozen.ownerKind ?? row.ownerKind ?? "");
  const partnerId = String(frozen.ownerPartnerId ?? row.ownerPartnerId ?? "");
  if (ownerKind !== "PARTNER" || !partnerId) return null;
  const shippedAt = asDate(row.shippedAt);
  if (row.status !== "SHIPPED" || !shippedAt) return null;

  const price = (frozen.priceAtAllocation ?? null) as { currency?: string; publicPrice?: string | null; sellerNet?: string | null } | null;
  const publicPrice = decimalToRappen(price?.publicPrice ?? null);
  const sellerNet = decimalToRappen(price?.sellerNet ?? null);
  const sellerNetOnly = publicPrice === null && sellerNet !== null;
  const name = [row.itemName].filter(Boolean).join(" ");
  return {
    allocationId: row.id,
    partnerId,
    unitId: row.unitId,
    orderRef: row.orderRef,
    channel: row.channel,
    productName: row.itemBrand && row.itemName && !row.itemName.toLowerCase().includes(row.itemBrand.toLowerCase()) ? `${row.itemBrand} ${name}` : name || null,
    sizeLabel: row.sizeLabel,
    labelCode: row.labelCode,
    shippedAt,
    salePriceRappen: override ? override.salePriceRappen : sellerNetOnly ? sellerNet : publicPrice,
    sellerNetOnly: override ? false : sellerNetOnly,
    currency: String(price?.currency ?? CURRENCY).toUpperCase(),
  };
}

export type ReturnState = { returnedAt: string | null; shipmentCancelledAt: string | null; returnKind: string | null };

export function returnStateOf(row: Pick<AllocationRow, "terms">): ReturnState {
  const t = row.terms ?? {};
  return {
    returnedAt: typeof t.returnedAt === "string" ? t.returnedAt : null,
    shipmentCancelledAt: typeof t.shipmentCancelledAt === "string" ? t.shipmentCancelledAt : null,
    returnKind: typeof t.returnKind === "string" ? t.returnKind : t.shipmentCancelledAt ? "SHIPMENT_CANCELLED" : null,
  };
}

export type AgreementRow = {
  id: string;
  version: number;
  currency: string;
  commissionRate: string | null;
  fixedFee: string | null;
  commissionMinRappen: number | null;
  handlingFeeRappen: number | null;
  returnWindowDays: number | null;
  minPayoutRappen: number | null;
  payoutFrequency: string | null;
  refundFeesOnReturn: boolean | null;
  priceBasis: string | null;
  commissionVatRateBp: number | null;
};

const FREQUENCIES: PayoutFrequency[] = ["WEEKLY", "BIWEEKLY", "MONTHLY"];

/**
 * Agreement row → integer terms. The commission % and the fixed commission are the existing `commissionRate`
 * (fraction, 0.1500 = 15 %) and `fixedFee` (CHF) columns; an agreement that does not state a commission gets the
 * owner default (10 %), and says so in the frozen snapshot.
 */
export function termsFromAgreement(row: AgreementRow): AgreementTerms {
  const bp = fractionToBp(row.commissionRate);
  const freq = FREQUENCIES.find((f) => f === row.payoutFrequency) ?? DEFAULT_FREQUENCY;
  return {
    id: row.id,
    version: Number(row.version),
    currency: String(row.currency ?? CURRENCY).toUpperCase(),
    commissionPercentBp: bp ?? DEFAULT_COMMISSION_BP,
    commissionPercentSource: bp === null ? "DEFAULT" : "AGREEMENT",
    commissionFixedRappen: Math.max(0, decimalToRappen(row.fixedFee) ?? 0),
    commissionMinRappen: Math.max(0, row.commissionMinRappen ?? 0),
    handlingFeeRappen: Math.max(0, row.handlingFeeRappen ?? 0),
    returnWindowDays: row.returnWindowDays ?? DEFAULT_RETURN_WINDOW_DAYS,
    minPayoutRappen: row.minPayoutRappen ?? DEFAULT_MIN_PAYOUT_RAPPEN,
    payoutFrequency: freq,
    refundFeesOnReturn: row.refundFeesOnReturn === true,
    priceBasis: (row.priceBasis === "EX_VAT" ? "EX_VAT" : "INC_VAT") as PriceBasis,
    commissionVatRateBp: Math.max(0, row.commissionVatRateBp ?? 0),
  };
}
