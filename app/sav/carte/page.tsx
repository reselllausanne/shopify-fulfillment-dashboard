"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { GorgiasWidget, WidgetOrder } from "@/lib/sav/gorgiasWidget";
import { Banner, Btn, Chip, btnCls, cardCls, fieldCls, savApi } from "../_components/ui";

/**
 * What the Gorgias card shows for a customer, rendered here the way Gorgias lays it out (a title, fields, buttons
 * under each order). Same data as Gorgias reads (/api/gorgias/widget), same actions. Lets the person check the texts
 * without opening Gorgias; the real card is configured once in Gorgias (docs/sav/GORGIAS-WIDGET.md).
 */

const FIELDS: Array<[keyof WidgetOrder, string]> = [
  ["etat", "État"],
  ["articles", "Articles"],
  ["livraison", "Livraison"],
  ["retard", "Retard"],
  ["colis", "Colis"],
  ["retour", "Retour"],
  ["question_theo", "Question à Théo"],
];

function OrderCard({ o, onDone, onError }: { o: WidgetOrder; onDone: (msg: string) => void; onError: (msg: string) => void }) {
  const [ask, setAsk] = useState(false);
  const [text, setText] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (body: Record<string, unknown>) => {
    setBusy(String(body.action));
    try {
      const r = await savApi<{ message: string }>("/api/gorgias/widget/action", body);
      onDone(r.message);
      setAsk(false);
      setText("");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-900 dark:text-slate-100">{o.numero}</span>
        <Chip>{o.canal}</Chip>
        <span className="text-xs text-slate-500">{o.date}</span>
        <span className="ml-auto font-medium">{o.montant}</span>
      </div>
      <dl className="mt-2 grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1">
        {FIELDS.map(([k, label]) => (
          <div key={k} className="contents">
            <dt className="text-xs uppercase tracking-wide text-slate-400">{label}</dt>
            <dd className={k === "retard" && o[k] !== "—" ? "font-medium text-red-700 dark:text-red-300" : "text-slate-800 dark:text-slate-200"}>{o[k]}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        {o.fiche_lien ? (
          <a href={o.fiche_lien} className={btnCls()} target="_blank" rel="noreferrer">
            Fiche commande
          </a>
        ) : null}
        {o.suivi_lien ? (
          <a href={o.suivi_lien} className={btnCls()} target="_blank" rel="noreferrer">
            Suivi du colis
          </a>
        ) : null}
        {o.ouvrir_retour_lien ? (
          <a href={o.ouvrir_retour_lien} className={btnCls()} target="_blank" rel="noreferrer">
            Ouvrir un retour
          </a>
        ) : null}
        {o.retard !== "—" ? (
          <Btn busy={busy === "late_informed"} onClick={() => void act({ action: "late_informed", order: o.numero })}>
            Client prévenu
          </Btn>
        ) : null}
        <Btn variant="primary" onClick={() => setAsk((v) => !v)}>
          Demander à Théo
        </Btn>
      </div>
      {ask ? (
        <div className="mt-3 space-y-2 rounded-md border border-slate-200 p-3 dark:border-slate-700">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="La question (ce que le client demande, ce que tu proposes)" className={fieldCls} aria-label="Question" />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> Urgent
          </label>
          <div className="flex justify-end gap-2">
            <Btn onClick={() => setAsk(false)}>Fermer</Btn>
            <Btn variant="primary" busy={busy === "ask_theo"} disabled={text.trim().length < 5} onClick={() => void act({ action: "ask_theo", order: o.numero, text, urgent })}>
              Envoyer à Théo
            </Btn>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function CardPreview() {
  const params = useSearchParams();
  const [email, setEmail] = useState(params.get("email") ?? "");
  const [data, setData] = useState<GorgiasWidget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (e: string) => {
    if (!e.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/gorgias/widget?email=${encodeURIComponent(e.trim())}`, { cache: "no-store" });
      const body = (await r.json()) as GorgiasWidget & { ok: boolean; error?: string };
      if (!r.ok || !body.ok) throw new Error(body.error ?? `Erreur ${r.status}`);
      setData(body);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const e = params.get("email");
    if (e) void load(e);
  }, [params, load]);

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Carte Gorgias</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Ce que l&apos;agent voit à droite du ticket, avec les mêmes boutons. Tester une adresse ici avant de l&apos;ouvrir dans Gorgias.</p>
        </div>
        <Link href="/sav/gorgias" className={btnCls()}>
          Tickets
        </Link>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void load(email);
        }}
      >
        <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="client@exemple.ch" className={fieldCls} aria-label="E-mail du client" />
        <Btn variant="primary" busy={busy} disabled={!email.trim()}>
          Voir la carte
        </Btn>
      </form>
      {error ? <Banner tone="red">{error}</Banner> : null}
      {notice ? <Banner tone="green">{notice}</Banner> : null}
      {data ? (
        <section className={`${cardCls} space-y-3`}>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Resell Lausanne</div>
            <div className="font-medium text-slate-900 dark:text-slate-100">{data.client}</div>
            <div className="text-sm text-slate-700 dark:text-slate-300">{data.resume}</div>
            {data.alerte ? <div className="mt-1 text-sm font-medium text-red-700 dark:text-red-300">{data.alerte}</div> : null}
          </div>
          {data.avertissements.map((w) => (
            <Banner key={w} tone="amber">
              {w}
            </Banner>
          ))}
          <ul className="space-y-3">
            {data.commandes.map((o) => (
              <OrderCard key={`${o.canal}-${o.numero}`} o={o} onDone={(m) => setNotice(m)} onError={setError} />
            ))}
          </ul>
          <div className="flex flex-wrap gap-2 border-t border-slate-200 pt-3 dark:border-slate-700">
            <a href={data.liens.fiche_client} className={btnCls()}>
              Toutes les commandes du client
            </a>
            <a href={data.liens.nouveau_retour} className={btnCls()}>
              Ouvrir un retour
            </a>
            <a href={data.liens.demandes} className={btnCls()}>
              Demandes à Théo
            </a>
          </div>
        </section>
      ) : null}
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-slate-500">Chargement…</div>}>
      <CardPreview />
    </Suspense>
  );
}
