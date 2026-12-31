"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { loadSavDecisions } from "@/lib/sav/weekly";
import { Banner, Chip, btnCls, cardCls, fmtDayTime, fmtMoney, savApi } from "../_components/ui";

type Listing = Awaited<ReturnType<typeof loadSavDecisions>>;
const SPANS = [7, 30];

/** What the SAV decided alone (lib/sav/weekly.ts): read once a week, to correct the trend and not the case. */
export default function SavDecisionsPage() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    savApi<Listing>(`/api/sav/decisions?jours=${days}`)
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(null);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [days]);

  const s = data?.summary;
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Décisions du SAV</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Ce que le SAV a décidé seul{data ? `, jusqu'à ${data.limit} CHF par commande` : ""}.</p>
        </div>
        <div className="flex gap-2" role="group" aria-label="Période">
          {SPANS.map((n) => (
            <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)} className={btnCls(days === n ? "primary" : "plain")}>
              {n} jours
            </button>
          ))}
        </div>
      </div>
      {error ? <Banner tone="red">{error}</Banner> : null}
      {!data && !error ? <div className="text-sm text-slate-500">Chargement…</div> : null}
      {data && s ? (
        <>
          <section className={`${cardCls} space-y-1`}>
            <p className="text-lg font-semibold text-slate-900 dark:text-slate-100">{fmtMoney(s.refunded)} rendus ou offerts aux clients</p>
            <p className="text-sm text-slate-600 dark:text-slate-300">{s.byMode.map((m) => `${m.count} × ${m.label.toLowerCase()}${m.amount > 0 ? ` (${fmtMoney(m.amount)})` : ""}`).join(" · ") || "Rien sur cette période."}</p>
            {data.openQuestions > 0 ? (
              <Link href="/sav/demandes" className="text-sm underline">
                {data.openQuestions} question{data.openQuestions > 1 ? "s" : ""} en attente de ta réponse
              </Link>
            ) : null}
          </section>
          {data.rows.length > 0 ? (
            <ul className={`${cardCls} divide-y divide-slate-200 dark:divide-slate-700`}>
              {data.rows.map((r) => (
                <li key={r.id} className="py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/sav/commande?q=${encodeURIComponent(r.orderName)}`} className="font-medium text-slate-900 underline dark:text-slate-100">
                      {r.orderName}
                    </Link>
                    <span className="text-slate-700 dark:text-slate-200">{r.label}</span>
                    {r.amount > 0 ? <span className="font-medium text-slate-900 dark:text-slate-100">{fmtMoney(r.amount, r.currency)}</span> : null}
                    {r.status === "FAILED" ? <Chip tone="red">Pas abouti</Chip> : r.status === "PENDING" ? <Chip tone="amber">En cours</Chip> : null}
                    <span className="text-xs text-slate-500 dark:text-slate-400">{fmtDayTime(r.createdAt)}</span>
                  </div>
                  {r.note ? <p className="text-slate-600 dark:text-slate-300">{r.note}</p> : null}
                  {r.status === "FAILED" && r.error ? <p className="text-red-700 dark:text-red-300">{r.error}</p> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
