/**
 * Galaxus order files (ORDP) carry no VAT rate, only the tax amount per unit (TAX_DETAILS_FIX/TAX_AMOUNT): the rate
 * stored on the order line used to be "0" while the invoice derived 8.1 % from that amount (galaxus/edi/mapper.ts).
 * The rate is taken from the amount and set to the nearest Swiss rate. Pure.
 */

const SWISS_RATES = [8.1, 3.8, 2.6];

/** "8.1", "2.6", … as stored on GalaxusOrderLine.vatRate; "0" when nothing says otherwise. */
export function galaxusLineVatRate(rawRate: unknown, taxAmountPerUnit: unknown, unitNetPrice: unknown): string {
  const given = Number(String(rawRate ?? "").trim());
  if (String(rawRate ?? "").trim() !== "" && Number.isFinite(given) && given > 0) return String(Math.round(given * 100) / 100);
  const tax = Number(String(taxAmountPerUnit ?? "").trim());
  const net = Number(String(unitNetPrice ?? "").trim());
  if (!Number.isFinite(tax) || !Number.isFinite(net) || tax <= 0 || net <= 0) return "0";
  const rate = (tax / net) * 100;
  // Rounding of the tax amount on cheap articles moves the ratio a little: the legal rate it stands for.
  const nearest = SWISS_RATES.reduce((best, r) => (Math.abs(r - rate) < Math.abs(best - rate) ? r : best), SWISS_RATES[0]);
  return String(Math.abs(nearest - rate) <= 0.3 ? nearest : Math.round(rate * 10) / 10);
}
