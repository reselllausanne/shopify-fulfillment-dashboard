/**
 * Foreign prices in Swiss francs, for comparing a shop abroad with our sale. Rates: the ECB daily reference
 * (free, no key), read at most every 12 hours; when it cannot be read, fixed rates close enough to rank offers.
 * Never used to charge anyone: only to say "about X CHF".
 */

/** CHF for one unit of the currency, used when the ECB cannot be read. */
export const FALLBACK_CHF: Record<string, number> = { CHF: 1, EUR: 0.94, USD: 0.8, GBP: 1.1, SEK: 0.085, DKK: 0.126, NOK: 0.08, PLN: 0.22, CZK: 0.038, JPY: 0.0053, CAD: 0.58, AUD: 0.52 };

const TTL_MS = 12 * 3_600_000;
let cached: { at: number; rates: Record<string, number> } | null = null;

/** ECB XML (EUR base) → CHF per unit of each currency. */
export function ratesFromEcbXml(xml: string): Record<string, number> | null {
  const perEur: Record<string, number> = { EUR: 1 };
  for (const m of xml.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) perEur[m[1]] = Number(m[2]);
  const chfPerEur = perEur.CHF;
  if (!(chfPerEur > 0)) return null;
  const out: Record<string, number> = {};
  for (const [cur, r] of Object.entries(perEur)) if (r > 0) out[cur] = chfPerEur / r;
  out.CHF = 1;
  return out;
}

export async function chfRates(f: typeof fetch = fetch, now = Date.now()): Promise<Record<string, number>> {
  if (cached && now - cached.at < TTL_MS) return cached.rates;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await f("https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml", { signal: controller.signal }).finally(() => clearTimeout(timer));
    const rates = res.ok ? ratesFromEcbXml(await res.text()) : null;
    if (rates) {
      cached = { at: now, rates: { ...FALLBACK_CHF, ...rates } };
      return cached.rates;
    }
  } catch {
    // The fixed rates below are good enough to rank offers.
  }
  return FALLBACK_CHF;
}

/** Amount in CHF, rounded to the centime; null when the currency is unknown. */
export function toChf(amount: number | null | undefined, currency: string | null | undefined, rates: Record<string, number>): number | null {
  if (amount == null || !Number.isFinite(amount)) return null;
  const rate = rates[String(currency ?? "").toUpperCase()];
  return rate ? Math.round(amount * rate * 100) / 100 : null;
}

/** Currency written in a price text ("€120,00", "US$ 99", "CHF 150.–", "£80"). */
export function currencyOfPriceText(raw: string | null | undefined): string | null {
  const s = String(raw ?? "");
  if (/CHF|Fr\.|SFr/i.test(s)) return "CHF";
  if (/€|EUR/i.test(s)) return "EUR";
  if (/£|GBP/i.test(s)) return "GBP";
  if (/SEK|kr\b/i.test(s)) return "SEK";
  if (/zł|PLN/i.test(s)) return "PLN";
  if (/\$|USD/i.test(s)) return "USD";
  return null;
}
