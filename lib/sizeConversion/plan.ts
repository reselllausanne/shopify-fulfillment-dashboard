/**
 * Which Shopify size titles are bare US numbers, and what they become. Pure: the dry-run and rename scripts
 * (scripts/size-conversion-*.ts) feed it database rows. Same resolver as the pipeline (galaxus/kickdb/sizeResolve.ts).
 */
import { SIZE_CHART_FILE } from "@/galaxus/kickdb/sizeCharts";
import { cleanUsLabel, isBareNumericSize, normalizeCrossEu, resolveEuSize, type EuSizeSource } from "@/galaxus/kickdb/sizeResolve";

type ChartRow = (typeof SIZE_CHART_FILE.charts)[number] & { source?: string };

/** The charts main.py had before 2026-12-17 (entries without a `source` note), with its brand rules. */
const LEGACY_CHARTS = (SIZE_CHART_FILE.charts as ChartRow[]).filter((c) => !c.source);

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
};

export type SizePlan = {
  /** The title the old pipeline gave this size on Shopify. */
  currentTitle: string | null;
  /** True when that title is a bare US number. */
  bare: boolean;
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
  if (legacy) return { currentTitle: legacy, bare: false, proposed: legacy, source: "chart" };
  if (!isBareNumericSize(us)) return { currentTitle: us, bare: false, proposed: us, source: "none" };
  const r = resolveEuSize({ stockxEu: null, otherSupplierEu: row.otherSupplierEu ?? null, brand: row.brand, gender: row.gender, us });
  return { currentTitle: us, bare: true, proposed: r.eu, source: r.source };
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
 * New option value names for one product: bare title -> EU, skipping a value whose EU name already exists
 * on the product or that two bare values would share (never two variants with the same size).
 */
export function planOptionRenames(
  values: { id: string; name: string }[],
  /** Bare US title -> EU name (null when no EU was found), from planSize. Other values are left alone. */
  proposedByTitle: Map<string, string | null>
): { renames: { id: string; from: string; to: string }[]; skipped: { from: string; to: string | null; why: string }[] } {
  const existing = new Set(values.map((v) => v.name));
  const renames: { id: string; from: string; to: string }[] = [];
  const skipped: { from: string; to: string | null; why: string }[] = [];
  const taken = new Set<string>();
  for (const v of values) {
    if (!isBareNumericSize(v.name) || !proposedByTitle.has(v.name)) continue;
    const to = proposedByTitle.get(v.name) ?? null;
    if (!to) {
      skipped.push({ from: v.name, to: null, why: "pas d'équivalent EU" });
      continue;
    }
    if (to === v.name) continue;
    if (existing.has(to) || taken.has(to)) {
      skipped.push({ from: v.name, to, why: "taille EU déjà présente sur le produit" });
      continue;
    }
    taken.add(to);
    renames.push({ id: v.id, from: v.name, to });
  }
  return { renames, skipped };
}
