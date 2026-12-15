"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { SavTaskRow } from "@/lib/sav/tasks";
import { TaskItem } from "../_components/TaskItem";
import { Banner, Btn, btnCls, cardCls, savApi } from "../_components/ui";

type Listing = { items: SavTaskRow[]; open: number; role: "admin" | "sav" | "logistics"; gorgias?: Record<string, string> };

export default function SavTasksPage() {
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await savApi<Listing>("/api/sav/tasks?status=all"));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [load]);

  const replace = (item: SavTaskRow) => setData((d) => (d ? { ...d, items: d.items.map((x) => (x.id === item.id ? item : x)), open: d.items.map((x) => (x.id === item.id ? item : x)).filter((x) => x.status === "OPEN").length } : d));
  const open = data?.items.filter((i) => i.status === "OPEN") ?? [];
  const closed = data?.items.filter((i) => i.status !== "OPEN") ?? [];
  const gorgias = data?.gorgias ?? {};

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Tâches SAV</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Ce que l&apos;entrepôt a vu revenir (décider ce que le client reçoit) et les colis bloqués chez La Poste (les chercher). Rien n&apos;est remboursé ni envoyé au client d&apos;ici : la décision est écrite puis faite là où elle se fait.</p>
        </div>
        <div className="flex gap-2">
          <Link href="/sav" className={btnCls()}>
            Aujourd&apos;hui
          </Link>
          <Link href="/sav/commande" className={btnCls()}>
            Fiche commande
          </Link>
        </div>
      </div>
      {error ? <Banner tone="red">{error}</Banner> : null}
      {data === null && !error ? <div className="text-sm text-slate-500">Chargement…</div> : null}

      {data ? (
        <section className={`${cardCls} space-y-3`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">À décider ({open.length})</h2>
          {open.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucune tâche en attente de décision.</p> : null}
          <ul className="space-y-3">
            {open.map((i) => (
              <TaskItem key={i.id} item={i} gorgiasUrl={gorgias[i.id]} onChanged={replace} onError={setError} />
            ))}
          </ul>
        </section>
      ) : null}

      {closed.length > 0 ? (
        <section className={`${cardCls} space-y-3`}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Décidées ({closed.length})</h2>
            {closed.length > 5 ? <Btn onClick={() => setShowAll((v) => !v)}>{showAll ? "Voir les 5 dernières" : "Tout voir"}</Btn> : null}
          </div>
          <ul className="space-y-3">
            {(showAll ? closed : closed.slice(0, 5)).map((i) => (
              <TaskItem key={i.id} item={i} onChanged={replace} onError={setError} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
