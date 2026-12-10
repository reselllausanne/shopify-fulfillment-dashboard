/**
 * Exact-match candidates for a `supplierSku` lookup.
 *
 * `supplierSku: { equals: s, mode: "insensitive" }` compiles to `ILIKE`, which cannot use
 * `SupplierVariant_supplierSku_idx`: each buy-plan line scanned the whole 5.8 GB table
 * (prod 2026-12-07: 5 338 calls, 12.6 s each, 13.6 TB read since 11-12). StockX SKUs are
 * stored upper-case, slugs lower-case; trying the raw, upper and lower spellings with `IN`
 * keeps the index and covers every case seen in the data.
 */
export function skuCaseVariants(skus: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const raw of skus) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    for (const v of [s, s.toUpperCase(), s.toLowerCase()]) {
      if (!out.includes(v)) out.push(v);
    }
  }
  return out;
}
