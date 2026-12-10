/**
 * Detect GTINs that are structurally valid (8/12/13/14 digits + mod-10 check digit, i.e. what
 * `feedValidation.isValidGtin` checks) but that Galaxus rejects as "GTIN not globally valid":
 * GS1 prefixes that are NOT product identifiers (restricted circulation, in-store, coupons,
 * unallocated). Audit evidence 26 Nov 2026: 3,627/3,627 reported keys pass the mod-10 check.
 *
 * Pure, NOT wired into the feed (behaviour change = separate PR). Used by the audit script.
 */

export type Gs1RestrictedReason =
  | "RCN_EAN13_PREFIX_2" // 20-29: restricted circulation numbers (store/internal)
  | "UPCA_NUMSYS_2_3_4_5" // UPC number system 2 (variable weight), 3 (NDC), 4 (in-store), 5 (coupons)
  | "UNALLOCATED_000000" // 000000xxxxxxx: reserved / unallocated
  | "COUPON_98_99" // 980-984, 99x: refund receipts / coupons
  | "EAN8_RESERVED"; // EAN-8 with prefix 0 or 2

export function gs1CheckDigitValid(digits: string): boolean {
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return false;
  const ds = digits.split("").map(Number);
  const check = ds.pop() ?? 0;
  let sum = 0;
  let weight = 3;
  for (let i = ds.length - 1; i >= 0; i -= 1) {
    sum += ds[i] * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return (10 - (sum % 10)) % 10 === check;
}

/** Reason a GTIN is a restricted/non-product GS1 number, or null when the prefix looks assignable. */
export function gs1RestrictedReason(gtin: string | null | undefined): Gs1RestrictedReason | null {
  const raw = String(gtin ?? "").trim();
  if (!/^\d+$/.test(raw) || ![8, 12, 13, 14].includes(raw.length)) return null;
  if (raw.length === 8) {
    return raw[0] === "0" || raw[0] === "2" ? "EAN8_RESERVED" : null;
  }
  // GTIN-14: drop the packaging indicator, judge the inner GTIN-13. UPC-A: left-pad to 13.
  const g13 = raw.length === 14 ? raw.slice(1) : raw.padStart(13, "0");
  if (/^0{6}/.test(g13)) return "UNALLOCATED_000000";
  if (g13[0] === "2") return "RCN_EAN13_PREFIX_2";
  if (/^0[2345]/.test(g13)) return "UPCA_NUMSYS_2_3_4_5";
  if (/^98[0-4]/.test(g13) || g13.startsWith("99")) return "COUPON_98_99";
  return null;
}
