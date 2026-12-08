"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { SavRequestRow } from "@/lib/sav/requests";
import { Banner, Btn, RequestLine, btnCls, cardCls, fieldCls, savApi } from "../_components/ui";

type Listing = { items: SavRequestRow[]; open: number; role: "admin" | "sav" | "logistics" };

function Row({ item, admin, onChanged, onError }: { item: SavRequestRow; admin: boolean; onChanged: (item: SavRequestRow) => void; onError: (message: string) => void }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (action: "approve" | "refuse" | "withdraw" | "reopen") => {
    setBusy(action);
    try {
      const r = await savApi<{ item: SavRequestRow }>(`/api/sav/requests/${item.id}`, { action, answer: answer.trim() || null });
      setAnswer("");
      onChanged(r.item);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link href={`/sav/commande?q=${encodeURIComponent(item.orderName)}`} className="font-semibold text-slate-900 underline dark:text-slate-100">
          Commande {item.orderName}
        </Link>
      </div>
      <RequestLine item={item}>
        {item.status === "OPEN" && admin ? (
          <>
            <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Réponse (obligatoire pour un refus)" className={`${fieldCls} sm:flex-1`} aria-label={`Réponse pour ${item.orderName}`} />
            <Btn variant="primary" busy={busy === "approve"} disabled={busy !== null} onClick={() => void act("approve")}>
              Accorder
            </Btn>
            <Btn variant="danger" busy={busy === "refuse"} disabled={busy !== null || answer.trim().length === 0} onClick={() => void act("refuse")}>
              Refuser
            </Btn>
          </>
        ) : null}
        {item.status === "OPEN" ? (
          <Btn busy={busy === "withdraw"} disabled={busy !== null} onClick={() => void act("withdraw")}>
            Retirer la demande
          </Btn>
        ) : (
          <Btn busy={busy === "reopen"} disabled={busy !== null} onClick={() => void act("reopen")}>
            Rouvrir
          </Btn>
        )}
      </RequestLine>
    </li>
  );
}

export default function SavRequestsPage() {
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await savApi<Listing>("/api/sav/requests?status=all"));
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

  const replace = (item: SavRequestRow) => setData((d) => (d ? { ...d, items: d.items.map((x) => (x.id === item.id ? item : x)), open: d.items.map((x) => (x.id === item.id ? item : x)).filter((x) => x.status === "OPEN").length } : d));
  const open = data?.items.filter((i) => i.status === "OPEN") ?? [];
  const closed = data?.items.filter((i) => i.status !== "OPEN") ?? [];
  const admin = data?.role === "admin";

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Demandes à Théo</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Les questions posées depuis une fiche commande, et leurs réponses.</p>
        </div>
        <Link href="/sav/commande" className={btnCls()}>
          Fiche commande
        </Link>
      </div>
      {error ? <Banner tone="red">{error}</Banner> : null}
      {data === null && !error ? <div className="text-sm text-slate-500">Chargement…</div> : null}

      {data ? (
        <section className={`${cardCls} space-y-3`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">En attente ({open.length})</h2>
          {open.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucune demande en attente.</p> : null}
          <ul className="space-y-4">
            {open.map((i) => (
              <Row key={i.id} item={i} admin={admin} onChanged={replace} onError={setError} />
            ))}
          </ul>
          {!admin && open.length > 0 ? <p className="text-xs text-slate-500 dark:text-slate-400">Théo répond ici ; la réponse s&apos;affiche aussi sur la fiche de la commande.</p> : null}
        </section>
      ) : null}

      {closed.length > 0 ? (
        <section className={`${cardCls} space-y-3`}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Répondues ({closed.length})</h2>
            {closed.length > 5 ? <Btn onClick={() => setShowAll((v) => !v)}>{showAll ? "Voir les 5 dernières" : "Tout voir"}</Btn> : null}
          </div>
          <ul className="space-y-4">
            {(showAll ? closed : closed.slice(0, 5)).map((i) => (
              <Row key={i.id} item={i} admin={admin} onChanged={replace} onError={setError} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
