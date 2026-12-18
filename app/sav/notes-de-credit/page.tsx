"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { CreditDueList } from "@/lib/sav/galaxusCreditDue";
import { Banner, Btn, Chip, btnCls, cardCls, fmtDay, fmtMoney, savApi } from "../_components/ui";

/** Galaxus orders invoiced and then cancelled (or come back): the credit notes still to make, oldest invoice first. */
const DEADLINE = new Date("2027-01-06T23:59:59+01:00");

export default function CreditDuePage() {
  const [data, setData] = useState<(CreditDueList & { ok?: boolean }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    try {
      setData(await savApi<CreditDueList>(`/api/sav/galaxus/credit-due${fresh ? "?fresh=1" : ""}`));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const daysLeft = Math.ceil((DEADLINE.getTime() - Date.now()) / 86_400_000);

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Notes de crédit Galaxus</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Commandes facturées à Galaxus puis annulées ou revenues chez nous. À traiter avant le 6 janvier{daysLeft > 0 ? ` (encore ${daysLeft} jours)` : ""}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/sav" className={btnCls()}>
            Aujourd&apos;hui
          </Link>
          <Link href="/sav/commande" className={btnCls()}>
            Fiche commande
          </Link>
          <Btn busy={busy} onClick={() => void load(true)}>
            Actualiser
          </Btn>
        </div>
      </div>

      {error ? <Banner tone="red">{error}</Banner> : null}
      {data === null && !error ? <div className="text-sm text-slate-500">Chargement (quelques secondes)…</div> : null}

      {data ? (
        <>
          <section className={`${cardCls} space-y-1`}>
            <div className="text-sm text-slate-800 dark:text-slate-100">
              <span className="font-semibold">{data.rows.length}</span> à faire, soit <span className="font-semibold">{fmtMoney(data.total)}</span> TTC.
            </div>
            <div className="text-xs text-slate-600 dark:text-slate-300">
              Déjà faites avec l&apos;outil : {data.made.count} ({fmtMoney(data.made.amount)}). Notées déjà réglées : {data.settled.count} ({fmtMoney(data.settled.amount)}).
            </div>
          </section>
          <Banner tone="amber">
            Avant chaque note : regarder dans Gorgias les mails de Galaxus sur cette commande. Si une note de crédit a déjà été demandée, faite ou payée, cliquer « Déjà réglée » sur la fiche. L&apos;outil ne connaît pas les notes faites ailleurs.
          </Banner>
          {data.rows.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Rien à créditer.</p> : null}
          <ul className="space-y-2">
            {data.rows.map((r) => (
              <li key={r.galaxusOrderId} className={`${cardCls} flex flex-wrap items-center justify-between gap-2`}>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-900 dark:text-slate-100">
                    <span>{r.galaxusOrderId}</span>
                    <span className="font-normal text-slate-600 dark:text-slate-300">{r.customer}</span>
                    {r.cameBack ? <Chip tone="amber">Colis revenu</Chip> : null}
                    {r.partial ? <Chip tone="blue">En partie livrée</Chip> : null}
                    {r.waiting ? <Chip tone="green">PDF à télécharger</Chip> : null}
                  </div>
                  <div className="truncate text-xs text-slate-600 dark:text-slate-300">{r.articles}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {r.invoices.length ? `Facture ${r.invoices.join(", ")}` : "Facture ?"}
                    {r.invoicedAt ? `, le ${fmtDay(r.invoicedAt)}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">{fmtMoney(r.gross)}</span>
                  <Link href={`/sav/commande?q=${encodeURIComponent(r.galaxusOrderId)}`} className={btnCls("primary")}>
                    Ouvrir la fiche
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
