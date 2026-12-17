/**
 * US → EU size resolution, the same rules as portable_product_upsert/size_resolution.py (both run the
 * cases of portable_product_upsert/size_cases.json, so they cannot drift). Order:
 *   1. StockX/KicksDB own EU size for the variant
 *   2. the same GTIN at another supplier that lists EU sizes (NER, bwz)
 *   3. the brand chart (portable_product_upsert/size_charts.json)
 *   4. none: a numeric US size is never published bare; callers skip and record it.
 */
import { SIZE_CHART_FILE } from "@/galaxus/kickdb/sizeCharts";

export type EuSizeSource = "stockx" | "other_supplier" | "chart" | "none";

const BARE_NUMERIC = /^\d{1,2}(\.\d)?$/;
const EU_CROSS = /^(\d{2})(?:[.,](5)|\s?([12])\/([23]))?$/;

/** A size like "6" or "10.5": only a number, nothing says which system. */
export function isBareNumericSize(label: string | null | undefined): boolean {
  return BARE_NUMERIC.test(String(label ?? "").trim());
}

export function normalizeChartBrand(brand: string | null | undefined): string {
  const b = String(brand ?? "").trim().toLowerCase();
  if (!b) return "";
  for (const rule of SIZE_CHART_FILE.brandAliases ?? []) {
    if ((rule.equals ?? []).some((x) => b === x)) return rule.to;
    if ((rule.contains ?? []).some((x) => b.includes(x))) return rule.to;
  }
  return b;
}

export function normalizeChartGender(gender: string | null | undefined): string {
  const g = String(gender ?? "").trim().toLowerCase();
  return SIZE_CHART_FILE.genderAliases?.[g] ?? g;
}

export function cleanUsLabel(raw: string | null | undefined): string {
  return String(raw ?? "").trim().replace(/^US\s*[MW]?\s*/i, "").trim();
}

/** Brand chart only. */
export function chartLookupEu(brand: string | null | undefined, gender: string | null | undefined, us: string | null | undefined): string | null {
  const b = normalizeChartBrand(brand);
  const g = normalizeChartGender(gender);
  const size = cleanUsLabel(us);
  if (!b || !g || !size) return null;
  for (const c of SIZE_CHART_FILE.charts) {
    if (c.brand.trim().toLowerCase() !== b) continue;
    const genders = [c.gender.toLowerCase(), ...(c.genderAliases ?? []).map((x) => x.toLowerCase())];
    if (!genders.includes(g)) continue;
    const i = c.US.indexOf(size);
    if (i >= 0 && i < c.EU.length) return c.EU[i];
  }
  return null;
}

/** An EU size listed by another supplier ("38", "36,5", "362/3") in the site's format, or null. */
export function normalizeCrossEu(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim().replace(/\s+/g, "");
  const m = EU_CROSS.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 15 || n > 52) return null;
  if (m[2]) return `${n}.5`;
  if (m[3]) return m[3] === "1" && m[4] === "2" ? `${n}.5` : `${n} ${m[3]}/${m[4]}`;
  return String(n);
}

export function resolveEuSize(input: {
  stockxEu?: string | null;
  otherSupplierEu?: string | null;
  brand?: string | null;
  gender?: string | null;
  us?: string | null;
}): { eu: string | null; source: EuSizeSource } {
  const s = String(input.stockxEu ?? "").replace(/EU/g, "").trim();
  if (s) return { eu: s, source: "stockx" };
  const o = normalizeCrossEu(input.otherSupplierEu);
  if (o) return { eu: o, source: "other_supplier" };
  const c = chartLookupEu(input.brand, input.gender, input.us);
  if (c) return { eu: c, source: "chart" };
  return { eu: null, source: "none" };
}
