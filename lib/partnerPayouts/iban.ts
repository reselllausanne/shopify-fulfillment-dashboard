/**
 * IBAN (ISO 13616) and BIC (ISO 9362) checks. Pure, no I/O.
 * The check digits are verified with the mod-97 rule of ISO 7064 on top of the length of the country.
 */

/** Length of the IBAN per country (ISO 13616 registry, countries that can receive a credit transfer here). */
export const IBAN_LENGTHS: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28,
  CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18,
  GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32,
  LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24,
  PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24, SM: 27, ST: 25, SV: 28,
  TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

/** Upper case, without spaces or separators. */
export function normalizeIban(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[\s.\-]/g, "").toUpperCase();
}

/** CH93 0076 2011 6238 5295 7 (groups of four, for reading). */
export function formatIban(raw: string | null | undefined): string {
  return normalizeIban(raw).replace(/(.{4})/g, "$1 ").trim();
}

/** CH93 **** **** **** 5295 7 : enough to recognise the account, never the whole number. */
export function maskIban(raw: string | null | undefined): string {
  const iban = normalizeIban(raw);
  if (iban.length < 8) return iban ? "****" : "";
  const head = iban.slice(0, 4);
  const tail = iban.slice(-5);
  const hidden = "*".repeat(iban.length - head.length - tail.length);
  return `${head}${hidden}${tail}`.replace(/(.{4})/g, "$1 ").trim();
}

/** The mod-97 remainder of the rearranged IBAN (1 for a valid one), computed piece by piece to stay in safe integers. */
export function iban97(iban: string): number {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const digits = code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder;
}

export type IbanCheck = { ok: true; iban: string; country: string; qrIban: boolean } | { ok: false; error: string };

/** A QR-IBAN (institution identifier 30000-31999) only receives QR-bill payments, not a plain credit transfer. */
export function isQrIban(iban: string): boolean {
  if (!/^(CH|LI)/.test(iban)) return false;
  const iid = Number(iban.slice(4, 9));
  return Number.isInteger(iid) && iid >= 30000 && iid <= 31999;
}

export function checkIban(raw: string | null | undefined): IbanCheck {
  const iban = normalizeIban(raw);
  if (!iban) return { ok: false, error: "IBAN requis." };
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return { ok: false, error: "IBAN invalide : 2 lettres de pays, 2 chiffres de contrôle, puis le numéro de compte." };
  const country = iban.slice(0, 2);
  const expected = IBAN_LENGTHS[country];
  if (!expected) return { ok: false, error: `IBAN du pays ${country} non accepté.` };
  if (iban.length !== expected) return { ok: false, error: `IBAN invalide : ${expected} caractères attendus pour ${country}, ${iban.length} saisis.` };
  if (iban97(iban) !== 1) return { ok: false, error: "IBAN invalide : la clé de contrôle ne correspond pas. Vérifiez chaque chiffre." };
  const qrIban = isQrIban(iban);
  if (qrIban) return { ok: false, error: "Ce numéro est un QR-IBAN (réservé aux factures QR). Indiquez l'IBAN normal du compte." };
  return { ok: true, iban, country, qrIban };
}

export function isValidIban(raw: string | null | undefined): boolean {
  return checkIban(raw).ok;
}

export function normalizeBic(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\s/g, "").toUpperCase();
}

/** 8 or 11 characters: bank (4 letters), country (2 letters), location (2), optional branch (3). */
export function isValidBic(raw: string | null | undefined): boolean {
  return /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(normalizeBic(raw));
}
