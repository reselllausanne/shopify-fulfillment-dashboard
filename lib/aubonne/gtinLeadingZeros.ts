/**
 * GTIN spellings that may sit in `KickDBVariant.gtin` for a Nike GTIN-14.
 *
 * Nike `available_gtins` carry leading zeros (14 digits); KickDB stores 12 or 13 digits.
 * Matching with `ltrim(gtin, '0') = ANY(...)` defeats `KickDBVariant_gtin_idx` and scanned
 * the whole table on every Aubonne tick (prod 2026-12-07: 9 864 calls, 1.2 s each, 4.8 TB
 * read since 11-12). Expanding each input to its 8/12/13/14-digit spellings and matching
 * `gtin = ANY(...)` keeps the index.
 */
export function gtinLeadingZeroVariants(gtins: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const raw of gtins) {
    const digits = String(raw ?? "").replace(/\D/g, "");
    const stripped = digits.replace(/^0+/, "");
    if (!stripped) continue;
    out.add(stripped);
    for (const len of [8, 12, 13, 14]) {
      if (stripped.length <= len) out.add(stripped.padStart(len, "0"));
    }
  }
  return Array.from(out);
}

/** Canonical key shared by all spellings of one GTIN. */
export function stripGtinLeadingZeros(gtin: string): string {
  return String(gtin ?? "").replace(/\D/g, "").replace(/^0+/, "");
}
