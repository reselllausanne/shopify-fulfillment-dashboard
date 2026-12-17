/**
 * Which Shopify size titles are bare US numbers, and what they become. Pure: the dry-run and rename scripts
 * (scripts/size-conversion-*.ts) feed it database rows. Same resolver as the pipeline (galaxus/kickdb/sizeResolve.ts).
 */
import { SIZE_CHART_FILE } from "@/galaxus/kickdb/sizeCharts";
import {
  chartLookupEu,
  cleanUsLabel,
  isBareNumericSize,
  wantsUsTitle,
  normalizeCrossEu,
  resolveEuSize,
  usFallbackTitle,
  type EuSizeSource,
} from "@/galaxus/kickdb/sizeResolve";

type ChartRow = (typeof SIZE_CHART_FILE.charts)[number] & { source?: string; legacy?: { US: string[]; EU: string[] } };

/**
 * The charts main.py had before 2026-12-17: entries never touched (no `source` note) as they are, and entries
 * corrected or extended since then through their `legacy` snapshot (the exact old lists).
 */
const LEGACY_CHARTS = (SIZE_CHART_FILE.charts as ChartRow[])
  .filter((c) => !c.source || c.legacy)
  .map((c) => (c.legacy ? { ...c, US: c.legacy.US, EU: c.legacy.EU } : c));

function legacyBrand(brand: string | null | undefined): string {
  const b = String(brand ?? "").trim().toLowerCase();
  if (b.includes("yeezy slide") || b.includes("yeezyslide") || (b.includes("yeezy") && b.includes("slide"))) return "yeezyslide";
  if (b.includes("yeezy") || b.includes("yeez")) return "adidas";
  if (b.includes("jordan")) return "air jordan";
  return b;
}

/** What the old pipeline found in its charts (exact gender, no unisex rule). */
export function legacyChartLookup(brand: string | null | undefined, gender: string | null | undefined, us: string): string | null {
  const b = legacyBrand(brand);
  const g = String(gender ?? "").trim().toLowerCase();
  if (!b || !g || !us) return null;
  for (const c of LEGACY_CHARTS) {
    if (c.brand.trim().toLowerCase() !== b) continue;
    const genders = [c.gender.toLowerCase(), ...(c.genderAliases ?? []).map((x) => x.toLowerCase())];
    if (!genders.includes(g)) continue;
    const i = c.US.indexOf(us);
    if (i >= 0 && i < c.EU.length) return c.EU[i];
  }
  return null;
}

export type SizeRow = {
  brand: string | null;
  gender: string | null;
  sizeUs: string | null;
  /** KickDBVariant.sizeEu as stored (a bare US number before the extract.ts fix). */
  sizeEu: string | null;
  /** EU size another supplier lists for the same GTIN (NER, bwz), raw. */
  otherSupplierEu?: string | null;
  /** KicksDB product_type ("sneakers" for shoes). Decides "US 9" for a footwear size with no EU. */
  productType?: string | null;
};

export type SizePlan = {
  /** The title the old pipeline gave this size on Shopify. */
  currentTitle: string | null;
  /** True when that title is a bare US number. */
  bare: boolean;
  /** True when the title came from an old chart value corrected since (Puma women "37" for US 6, now "36"). */
  fix?: boolean;
  proposed: string | null;
  source: EuSizeSource;
};

export function planSize(row: SizeRow): SizePlan {
  const us = cleanUsLabel(row.sizeUs);
  const storedEu = String(row.sizeEu ?? "").replace(/^EU\s*/i, "").trim();
  // A real StockX EU size: the title was already EU.
  if (storedEu && storedEu !== us) return { currentTitle: storedEu, bare: false, proposed: storedEu, source: "stockx" };
  if (!us) return { currentTitle: null, bare: false, proposed: null, source: "none" };
  const legacy = legacyChartLookup(row.brand, row.gender, us);
  if (legacy) {
    const now = chartLookupEu(row.brand, row.gender, us);
    if (now && now !== legacy) return { currentTitle: legacy, bare: false, fix: true, proposed: now, source: "chart" };
    return { currentTitle: legacy, bare: false, proposed: legacy, source: "chart" };
  }
  if (!isBareNumericSize(us)) return { currentTitle: us, bare: false, proposed: us, source: "none" };
  const r = resolveEuSize({ stockxEu: null, otherSupplierEu: row.otherSupplierEu ?? null, brand: row.brand, gender: row.gender, us });
  if (r.eu) return { currentTitle: us, bare: true, proposed: r.eu, source: r.source };
  // No EU anywhere: a shoe is still sold, titled "US 9"; a bare number on clothing (waist 32) stays as it is.
  return { currentTitle: us, bare: true, proposed: wantsUsTitle(us, row.productType) ? usFallbackTitle(us) : null, source: "none" };
}

/** One EU size per GTIN from other suppliers' raw sizes; ambiguous GTINs dropped. */
export function crossEuByGtin(rows: { gtin: string; eu: string | null }[]): Map<string, string> {
  const sets = new Map<string, Set<string>>();
  for (const r of rows) {
    const eu = normalizeCrossEu(r.eu);
    if (!eu) continue;
    const key = String(r.gtin).trim().replace(/^0+/, "");
    const set = sets.get(key) ?? new Set<string>();
    set.add(eu);
    sets.set(key, set);
  }
  const out = new Map<string, string>();
  for (const [k, set] of sets) if (set.size === 1) out.set(k, [...set][0]);
  return out;
}

/**
 * New option value names for one product: each value listed in proposedByTitle (bare US number or a title from a
 * corrected chart) gets its new name. A value whose new name is held by a value that stays is skipped, as are two
 * values heading for the same name: never two variants with the same size. Chains ("37" -> "36" while "36" ->
 * "35.5") are fine; twoStep then says the names must go through temporary ones (Shopify refuses a duplicate even
 * for a moment).
 */
export function planOptionRenames(
  values: { id: string; name: string }[],
  /** Current title -> new name (null when there is none), from planSize. Other values are left alone. */
  proposedByTitle: Map<string, string | null>
): {
  renames: { id: string; from: string; to: string }[];
  skipped: { from: string; to: string | null; why: string }[];
  twoStep: boolean;
} {
  const skipped: { from: string; to: string | null; why: string }[] = [];
  let candidates: { id: string; from: string; to: string }[] = [];
  const seen = new Map<string, number>();
  for (const v of values) {
    if (!proposedByTitle.has(v.name)) continue;
    const to = proposedByTitle.get(v.name) ?? null;
    if (!to) {
      skipped.push({ from: v.name, to: null, why: "pas d'équivalent EU" });
      continue;
    }
    if (to === v.name) continue;
    candidates.push({ id: v.id, from: v.name, to });
    seen.set(to, (seen.get(to) ?? 0) + 1);
  }
  for (const c of candidates.filter((c) => (seen.get(c.to) ?? 0) > 1)) {
    skipped.push({ from: c.from, to: c.to, why: "deux tailles vers la même taille EU" });
  }
  candidates = candidates.filter((c) => (seen.get(c.to) ?? 0) === 1);
  // Drop renames whose target is a name that stays, until nothing changes (a dropped rename keeps its name).
  for (;;) {
    const leaving = new Set(candidates.map((c) => c.from));
    const staying = new Set(values.map((v) => v.name).filter((n) => !leaving.has(n)));
    const blocked = candidates.filter((c) => staying.has(c.to));
    if (!blocked.length) break;
    for (const c of blocked) skipped.push({ from: c.from, to: c.to, why: "taille EU déjà présente sur le produit" });
    candidates = candidates.filter((c) => !staying.has(c.to));
  }
  const names = new Set(values.map((v) => v.name));
  return { renames: candidates, skipped, twoStep: candidates.some((c) => names.has(c.to)) };
}
