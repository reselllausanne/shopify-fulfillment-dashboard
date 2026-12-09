"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { SavTaskRow } from "@/lib/sav/tasks";
import { Banner, Btn, Chip, WHO, btnCls, cardCls, fieldCls, fmtDayTime, savApi } from "../_components/ui";

type Listing = { items: SavTaskRow[]; open: number; role: "admin" | "sav" | "logistics" };

const CHANNEL_WORD: Record<string, string> = { SHOPIFY: "Shopify", GALAXUS_DIRECT: "Galaxus direct", GALAXUS_WAREHOUSE: "Galaxus entrepôt", DECATHLON: "Decathlon" };
const QC_WORD: Record<string, string> = { PENDING: "contrôle à faire", QUARANTINE: "quarantaine", PASSED: "contrôlée" };

/** Where the order can be looked at: the order file for Shopify, the channel's page otherwise. */
function orderHref(t: SavTaskRow): string | null {
  const ch = String(t.channel ?? "").toUpperCase();
  if (!t.channel || ch.startsWith("SHOPIFY")) return `/sav/commande?q=${encodeURIComponent(t.orderName)}`;
  if (ch === "GALAXUS_DIRECT") return "/galaxus/direct-delivery";
  if (ch === "GALAXUS_WAREHOUSE") return "/galaxus/warehouse";
  if (ch === "DECATHLON") return "/decathlon/orders";
  return null;
}

function Task({ item, onChanged, onError }: { item: SavTaskRow; onChanged: (item: SavTaskRow) => void; onError: (message: string) => void }) {
  const [decision, setDecision] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const d = item.details;
  const act = async (action: "done" | "dismiss" | "reopen") => {
    setBusy(action);
    try {
      const r = await savApi<{ item: SavTaskRow }>(`/api/sav/tasks/${item.id}`, { action, decision: decision.trim() || null });
      setDecision("");
      onChanged(r.item);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const href = orderHref(item);
  const facts: string[] = [];
  if (d?.stockWord) facts.push(`Paire : ${d.stockWord}.`);
  if (d?.qcState && d.seenBy === "WAREHOUSE") facts.push(`Contrôle : ${QC_WORD[d.qcState] ?? d.qcState}${d.condition && d.condition !== "UNKNOWN" ? `, état ${d.condition.toLowerCase()}` : ""}${d.boxCondition && d.boxCondition !== "UNKNOWN" ? `, boîte ${d.boxCondition.toLowerCase()}` : ""}.`);
  if (d?.returnRef) facts.push(`Référence du retour : ${d.returnRef}.`);
  if (d?.note && d.qcState !== "QUARANTINE") facts.push(`Note de l'entrepôt : ${d.note}`);
  if (d?.soldChf) facts.push(`Vendue ${d.soldChf.toFixed(2)} CHF.`);
  if (d?.labelCode) facts.push(`Étiquette ${d.labelCode}.`);
  return (
    <li className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={item.status === "OPEN" ? "amber" : item.status === "DONE" ? "green" : "slate"}>{item.status === "OPEN" ? "À décider" : item.status === "DONE" ? "Décidée" : "Sans suite"}</Chip>
        {item.channel ? <Chip>{CHANNEL_WORD[item.channel] ?? item.channel}</Chip> : null}
        <Chip>{d?.seenBy === "WAREHOUSE" ? "Scannée à l'entrepôt" : "Notée dans le carnet"}</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {WHO[item.createdBy] ?? item.createdBy}, {fmtDayTime(item.createdAt)}
        </span>
      </div>
      <p className="mt-1 font-medium text-slate-900 dark:text-slate-100">{item.title}</p>
      {facts.length ? (
        <ul className="mt-1 space-y-0.5 text-slate-700 dark:text-slate-300">
          {facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      {item.status !== "OPEN" ? (
        <p className="mt-1 whitespace-pre-wrap text-slate-600 dark:text-slate-300">
          <span className="font-medium">{WHO[item.decidedBy ?? ""] ?? item.decidedBy ?? "Décision"}</span>, {fmtDayTime(item.decidedAt)}
          {item.decision ? ` : ${item.decision}` : ""}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {href ? (
          <Link href={href} className={btnCls()}>
            {item.channel && !String(item.channel).toUpperCase().startsWith("SHOPIFY") ? "Voir les commandes du canal" : "Fiche commande"}
          </Link>
        ) : null}
        {item.status === "OPEN" ? (
          <>
            <input value={decision} onChange={(e) => setDecision(e.target.value)} placeholder="Décision : remboursé 189.00 CHF sur la carte, échange, refusé car portée…" className={`${fieldCls} sm:flex-1`} aria-label={`Décision pour ${item.orderName}`} />
            <Btn variant="primary" busy={busy === "done"} disabled={busy !== null || decision.trim().length === 0} onClick={() => void act("done")}>
              Décision prise
            </Btn>
            <Btn busy={busy === "dismiss"} disabled={busy !== null} onClick={() => void act("dismiss")}>
              Sans suite
            </Btn>
          </>
        ) : (
          <Btn busy={busy === "reopen"} disabled={busy !== null} onClick={() => void act("reopen")}>
            Rouvrir
          </Btn>
        )}
      </div>
    </li>
  );
}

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

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Tâches SAV</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Ce que l&apos;entrepôt a vu revenir : à vous de décider ce que le client reçoit. Rien n&apos;est remboursé d&apos;ici, la décision est écrite puis faite là où elle se fait.</p>
        </div>
        <Link href="/sav/commande" className={btnCls()}>
          Fiche commande
        </Link>
      </div>
      {error ? <Banner tone="red">{error}</Banner> : null}
      {data === null && !error ? <div className="text-sm text-slate-500">Chargement…</div> : null}

      {data ? (
        <section className={`${cardCls} space-y-3`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">À décider ({open.length})</h2>
          {open.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun retour en attente de décision.</p> : null}
          <ul className="space-y-3">
            {open.map((i) => (
              <Task key={i.id} item={i} onChanged={replace} onError={setError} />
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
              <Task key={i.id} item={i} onChanged={replace} onError={setError} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
