/**
 * Family performance over the history window, pooled toward a brand prior (and the brand
 * toward the account) so a family with a handful of clicks does not swing. Pure.
 *
 * Reported only: the study found family rates do not rank new products.
 */

export type Metrics = {
  clicks: number;
  costChf: number;
  conversions: number;
  valueChf: number;
};

export type PooledStats = Metrics & {
  /** Conversions per click, shrunk toward the prior. */
  cvrPooled: number | null;
  /** Value / cost, shrunk toward the prior. */
  roasPooled: number | null;
};

export type PoolingStrength = {
  familyPriorClicks: number;
  familyPriorCostChf: number;
  brandPriorClicks: number;
  brandPriorCostChf: number;
};

export function emptyMetrics(): Metrics {
  return { clicks: 0, costChf: 0, conversions: 0, valueChf: 0 };
}

export function addMetrics(into: Metrics, m: Metrics): Metrics {
  into.clicks += m.clicks;
  into.costChf += m.costChf;
  into.conversions += m.conversions;
  into.valueChf += m.valueChf;
  return into;
}

export function roas(m: Metrics): number | null {
  return m.costChf > 0 ? m.valueChf / m.costChf : null;
}

/** (x + k * prior) / (n + k): the empirical-Bayes shrink of a rate x / n. */
export function shrink(x: number, n: number, prior: number | null, k: number): number | null {
  if (prior == null || !Number.isFinite(prior)) return n > 0 ? x / n : null;
  if (!(n + k > 0)) return null;
  return (x + k * prior) / (n + k);
}

/** Brand key for the prior: the feed brand, lower-cased. */
export function brandKey(brand: string | null | undefined): string {
  const b = String(brand ?? "").trim().toLowerCase();
  return b || "(none)";
}

export type FamilyStatsResult = {
  account: PooledStats;
  brands: Map<string, PooledStats>;
  families: Map<string, PooledStats & { brand: string }>;
};

/**
 * `rows`: one entry per offer (or any grain) with its family, brand and metrics.
 * A family spanning brands (collabs) takes the brand that carries most of its clicks.
 */
export function computeFamilyStats(
  rows: Iterable<{ family: string; brand: string; metrics: Metrics }>,
  k: PoolingStrength
): FamilyStatsResult {
  const account = emptyMetrics();
  const brandRaw = new Map<string, Metrics>();
  const familyRaw = new Map<string, Metrics>();
  const familyBrandClicks = new Map<string, Map<string, number>>();

  for (const row of rows) {
    addMetrics(account, row.metrics);
    addMetrics(brandRaw.get(row.brand) ?? brandRaw.set(row.brand, emptyMetrics()).get(row.brand)!, row.metrics);
    addMetrics(familyRaw.get(row.family) ?? familyRaw.set(row.family, emptyMetrics()).get(row.family)!, row.metrics);
    const byBrand = familyBrandClicks.get(row.family) ?? new Map<string, number>();
    byBrand.set(row.brand, (byBrand.get(row.brand) ?? 0) + row.metrics.clicks + 1e-9);
    familyBrandClicks.set(row.family, byBrand);
  }

  const accountCvr = account.clicks > 0 ? account.conversions / account.clicks : null;
  const accountRoas = roas(account);
  const accountStats: PooledStats = { ...account, cvrPooled: accountCvr, roasPooled: accountRoas };

  const brands = new Map<string, PooledStats>();
  for (const [brand, m] of brandRaw) {
    brands.set(brand, {
      ...m,
      cvrPooled: shrink(m.conversions, m.clicks, accountCvr, k.brandPriorClicks),
      roasPooled: shrink(m.valueChf, m.costChf, accountRoas, k.brandPriorCostChf),
    });
  }

  const families = new Map<string, PooledStats & { brand: string }>();
  for (const [family, m] of familyRaw) {
    const byBrand = familyBrandClicks.get(family)!;
    const brand = [...byBrand.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    const prior = brands.get(brand) ?? accountStats;
    families.set(family, {
      ...m,
      brand,
      cvrPooled: shrink(m.conversions, m.clicks, prior.cvrPooled, k.familyPriorClicks),
      roasPooled: shrink(m.valueChf, m.costChf, prior.roasPooled, k.familyPriorCostChf),
    });
  }

  return { account: accountStats, brands, families };
}
