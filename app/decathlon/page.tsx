"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Card, EmptyState, ErrorNote, Loading, Notice, PageHeader } from "@/app/warehouse/_components/ui";
import type { DecathlonStatus } from "@/decathlon/stock/status";
import { ago } from "@/lib/admin/systems";

const chf = (n: number) => `${n.toLocaleString("fr-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} CHF`;
const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich", day: "numeric", month: "long" });

/**
 * Decathlon sells the pairs of our shelves and nothing else: stock, prices, orders, returns and payouts run by
 * themselves (decathlon/stock/loop.ts). This page says what is on sale, what needs a look, and what the sales bring.
 */
export default function DecathlonPage() {
  const [status, setStatus] = useState<DecathlonStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/decathlon", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error ?? `Erreur ${res.status}`);
      setStatus(data.status);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [load]);

  const s = status;
  const last = s?.lastOkAt ? ago(new Date(s.lastOkAt), new Date()) : "jamais";
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-6">
      <PageHeader
        title="Decathlon"
        subtitle={
          !s ? undefined : s.mode === "off" ? "Éteint : rien n'est en vente." : s.offers == null ? "En attente du premier envoi." : `${s.offers} articles en vente, ${s.pairs ?? 0} paires de notre stock. Dernier envoi ${last}.${s.mode === "shadow" ? " Essai : rien n'est écrit chez Decathlon." : ""}`
        }
        actions={
          <div className="flex gap-4 text-sm font-medium">
            <Link className="underline" href="/decathlon/orders">Commandes</Link>
            <Link className="underline" href="/warehouse/returns">Retours</Link>
          </div>
        }
      />
      {error ? <ErrorNote error={error} onRetry={() => void load()} /> : null}
      {!s && !error ? <Loading /> : null}
      {s?.lastError ? <Notice tone="red">{s.lastError}</Notice> : null}
      {s ? (
        <Card title="À regarder">
          {s.problems.length === 0 ? (
            <EmptyState title="Rien à signaler" />
          ) : (
            <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
              {s.problems.map((p, i) => (
                <li key={i} className="py-2">
                  {p.ref ? <span className="font-semibold">{p.ref} : </span> : null}
                  {p.words}
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
      {s?.payout ? (
        <Card title="Versements">
          <p className="text-sm">
            {s.payout.last30.days} derniers jours : {s.payout.last30.sales} vente{s.payout.last30.sales > 1 ? "s" : ""} pour {chf(s.payout.last30.salesChf)}, {chf(s.payout.last30.refundedChf)} remboursés. Reste pour nous après commission et TVA : <strong>{chf(s.payout.last30.netChf)}</strong>.
          </p>
          <p className="mt-1 text-sm text-slate-500">
            Solde chez Decathlon : {chf(s.payout.balanceChf)}.{s.payout.lastTransfer ? ` Dernier virement : ${chf(s.payout.lastTransfer.chf)} le ${day(s.payout.lastTransfer.at)}.` : ""}
          </p>
        </Card>
      ) : null}
      {s?.notSold.length ? (
        <Card title="En stock mais pas en vente là-bas">
          <ul className="space-y-1 text-sm">
            {s.notSold.map((x) => (
              <li key={x.words}>
                {x.pairs} paire{x.pairs > 1 ? "s" : ""} : {x.words}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
