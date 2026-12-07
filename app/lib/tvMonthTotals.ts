import { computeDailyMetrics } from "@/app/lib/metricsDaily";

export type TvMonthTotals = {
  salesChf: number;
  marginChf: number;
  adsSpendChf: number;
  netMarginChf: number;
};

/**
 * Month strip = sum of the same daily metrics rows (dashboard "marge du jour").
 * Each day already nets ads (totalNetAfterAdsChf) — do not subtract ads again.
 */
export async function buildTvMonthTotals(input: {
  todayKey: string; // YYYY-MM-DD Zurich
}): Promise<TvMonthTotals> {
  const { todayKey } = input;
  const monthPrefix = todayKey.slice(0, 7);
  const dayNum = Math.max(1, Number(todayKey.slice(8, 10)) || 1);
  const body = await computeDailyMetrics(dayNum);
  const rows = body.rows.filter((r) => r.date.startsWith(monthPrefix));

  let salesChf = 0;
  let marginChf = 0;
  let adsSpendChf = 0;
  let netMarginChf = 0;
  for (const r of rows) {
    salesChf += Number(r.salesChf) || 0;
    marginChf += Number(r.totalMarginChf) || 0;
    adsSpendChf += Number(r.adsSpendChf) || 0;
    netMarginChf += Number(r.totalNetAfterAdsChf) || 0;
  }
  return {
    salesChf: Math.round(salesChf * 100) / 100,
    marginChf: Math.round(marginChf * 100) / 100,
    adsSpendChf: Math.round(adsSpendChf * 100) / 100,
    netMarginChf: Math.round(netMarginChf * 100) / 100,
  };
}
