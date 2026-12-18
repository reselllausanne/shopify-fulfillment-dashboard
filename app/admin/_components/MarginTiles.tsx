"use client";

import Link from "next/link";
import { cardCls } from "@/app/sav/_components/ui";
import { usePoll } from "./usePoll";

/**
 * What the old /dashboard still had to say, in one row: sales, total margin and net after ads for today, 7 and 30 days
 * (/api/metrics/daily, sell date, Europe/Zurich), plus the Shopify orders still without a purchase cost. The reconcile
 * tool for those never moved: the tile opens the old Shopify home.
 */

type Totals = { salesChf: number; totalMarginChf: number; totalNetAfterAdsChf: number; ordersCount: number; missingCostCount: number };
type Daily = { totals: Totals };
type Unmatched = { ok: true; days: number; count: number; netTotalChf: number };

const EVERY_MS = 10 * 60_000;
const NUM = new Intl.NumberFormat("fr-CH", { maximumFractionDigits: 0 });
const chf = (n: number) => `${NUM.format(Math.round(n))} CHF`;
const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1).replace(".", ",")} %` : "—");

const PERIODS: Array<[string, number]> = [
  ["Aujourd'hui", 1],
  ["7 jours", 7],
  ["30 jours", 30],
];

function PeriodTile({ label, range }: { label: string; range: number }) {
  const { data, error } = usePoll<Daily>(`/api/metrics/daily?range=${range}`, EVERY_MS);
  const t = data?.totals;
  return (
    <div className={`${cardCls} space-y-1`}>
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
      {error ? (
        <p className="text-sm text-red-600 dark:text-red-400">Indisponible : {error}</p>
      ) : !t ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">…</p>
      ) : (
        <dl className="space-y-0.5 text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-slate-600 dark:text-slate-300">Ventes</dt>
            <dd className="font-semibold text-slate-900 dark:text-slate-100">
              {chf(t.salesChf)} <span className="font-normal text-slate-500 dark:text-slate-400">· {t.ordersCount} cmd</span>
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-slate-600 dark:text-slate-300">Marge totale</dt>
            <dd className="font-semibold text-slate-900 dark:text-slate-100">
              {chf(t.totalMarginChf)} <span className="font-normal text-slate-500 dark:text-slate-400">· {pct(t.totalMarginChf, t.salesChf)}</span>
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-slate-600 dark:text-slate-300">Net après pubs</dt>
            <dd className={`font-semibold ${t.totalNetAfterAdsChf < 0 ? "text-red-600 dark:text-red-400" : "text-slate-900 dark:text-slate-100"}`}>{chf(t.totalNetAfterAdsChf)}</dd>
          </div>
          {t.missingCostCount > 0 ? <p className="pt-1 text-xs text-amber-700 dark:text-amber-400">{t.missingCostCount} ligne(s) sans coût d&apos;achat : marge incomplète.</p> : null}
        </dl>
      )}
    </div>
  );
}

function UnmatchedTile() {
  const { data, error } = usePoll<Unmatched>("/api/orders/unmatched?days=30", EVERY_MS);
  return (
    <Link href="/" className={`${cardCls} block space-y-1 transition hover:border-slate-400 dark:hover:border-slate-500`}>
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Commandes sans coût d&apos;achat</p>
      {error ? (
        <p className="text-sm text-red-600 dark:text-red-400">Indisponible : {error}</p>
      ) : !data ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">…</p>
      ) : (
        <>
          <p className={`text-lg font-semibold ${data.count > 0 ? "text-amber-700 dark:text-amber-400" : "text-slate-900 dark:text-slate-100"}`}>
            {data.count} <span className="text-sm font-normal text-slate-500 dark:text-slate-400">· {chf(data.netTotalChf)} sur {data.days} jours</span>
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">Shopify, payées, sans achat rattaché. Rattacher sur l&apos;ancien écran →</p>
        </>
      )}
    </Link>
  );
}

export function MarginTiles() {
  return (
    <section className="space-y-2">
      <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Marge et ventes</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {PERIODS.map(([label, range]) => (
          <PeriodTile key={range} label={label} range={range} />
        ))}
        <UnmatchedTile />
      </div>
    </section>
  );
}
