"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { SavRequestRow } from "@/lib/sav/requests";
import type { SavTaskRow } from "@/lib/sav/tasks";
import type { LateUnit, ReturnFileRow, ReturnRow, SavToday } from "@/lib/sav/today";
import { GorgiasNotConfigured, GorgiasTicketRow } from "./_components/GorgiasParts";
import { AskTheo } from "./_components/AskTheo";
import { RequestItem } from "./_components/RequestItem";
import { TaskItem, orderHref, orderLinkWord } from "./_components/TaskItem";
import { Banner, Btn, Chip, btnCls, cardCls, fmtDay, fmtDayTime, savApi } from "./_components/ui";

type Today = SavToday & { role: "admin" | "sav" | "logistics" };

const TODAY = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", weekday: "long", day: "numeric", month: "long" });
const TIME = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });

const LATE_WORD: Record<LateUnit["kind"], { label: string; tone: "red" | "amber" }> = {
  ETA_PASSED: { label: "Promesse dépassée", tone: "red" },
  NO_ARRIVAL: { label: "Pas arrivée", tone: "amber" },
  NOT_BOUGHT: { label: "Pas achetée", tone: "amber" },
};

function Section({ title, count, hint, more, children }: { title: string; count: number; hint?: string; more?: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <section className={`${cardCls} space-y-3`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {title} <span className="text-slate-500 dark:text-slate-400">({count})</span>
          </h2>
          {hint ? <p className="text-xs text-slate-500 dark:text-slate-400">{hint}</p> : null}
        </div>
        {more ? (
          <Link href={more.href} className={btnCls()}>
            {more.label}
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function LateRow({ u, onHandled }: { u: LateUnit; onHandled: (id: string) => void }) {
  const href = orderHref(u.channel, u.orderName);
  const w = LATE_WORD[u.kind];
  return (
    <li className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={w.tone}>{w.label}</Chip>
        <Chip>{u.channelLabel}</Chip>
        {u.express ? <Chip tone="blue">Express</Chip> : null}
        <span className="font-semibold text-slate-900 dark:text-slate-100">{u.orderName}</span>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          commandée le {fmtDay(u.orderedAt)} ({u.ageDays} j){u.customerName ? ` · ${u.customerName}` : ""}
        </span>
      </div>
      <p className="mt-1 text-slate-900 dark:text-slate-100">
        {u.productName}
        {u.sizeLabel ? ` (${u.sizeLabel})` : ""} <span className="text-slate-500 dark:text-slate-400">· {u.stateLabel}</span>
      </p>
      <p className="text-slate-700 dark:text-slate-300">{u.text}</p>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {u.supplierName ? `Fournisseur ${u.supplierName}${u.supplierRef ? ` ${u.supplierRef}` : ""}` : "Aucun achat"}
        {u.tracking ? ` · colis ${u.tracking}` : ""}
        {u.eta ? ` · promis le ${fmtDay(u.eta)}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {href ? (
          <Link href={href} className={btnCls()}>
            {orderLinkWord(u.channel)}
          </Link>
        ) : null}
        <Btn onClick={() => onHandled(u.id)}>Client prévenu</Btn>
        <AskTheo order={u.orderName} />
      </div>
    </li>
  );
}

function ReturnFileLine({ r }: { r: ReturnFileRow }) {
  const href = orderHref(r.platform === "decathlon" ? "DECATHLON" : "SHOPIFY", r.orderName);
  return (
    <li className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={r.owner === "WAREHOUSE" ? "slate" : "amber"}>{r.owner === "WAREHOUSE" ? "Entrepôt" : "SAV"}</Chip>
        <Chip>{r.platform === "decathlon" ? "Decathlon" : "Shopify"}</Chip>
        <span className="font-medium text-slate-900 dark:text-slate-100">{r.orderName}</span>
        <span className="text-xs text-slate-500 dark:text-slate-400">ouvert le {fmtDay(r.createdAt)}</span>
      </div>
      {r.productTitle ? <p className="mt-1 text-slate-900 dark:text-slate-100">{r.productTitle}</p> : null}
      <p className="text-slate-700 dark:text-slate-300">{r.word}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {href ? (
          <Link href={href} className={btnCls()}>
            {orderLinkWord(r.platform === "decathlon" ? "DECATHLON" : "SHOPIFY")}
          </Link>
        ) : null}
        <Link href={`/ops/retours?retour=${r.id}`} className={btnCls("primary")}>
          Traiter le retour
        </Link>
        <AskTheo order={r.orderName} />
      </div>
    </li>
  );
}

function ReturnLine({ r }: { r: ReturnRow }) {
  const href = orderHref(r.channel, r.orderName);
  return (
    <li className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={r.taskId ? "amber" : "slate"}>{r.taskId ? "Tâche ouverte" : "Sans tâche"}</Chip>
        {r.channelLabel ? <Chip>{r.channelLabel}</Chip> : null}
        <Chip>{r.seenBy === "WAREHOUSE" ? "Scannée à l'entrepôt" : "Notée dans le carnet"}</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">{fmtDayTime(r.since)}</span>
      </div>
      <p className="mt-1 text-slate-900 dark:text-slate-100">{r.title}</p>
      {r.stockWord ? <p className="text-slate-700 dark:text-slate-300">Paire : {r.stockWord}.</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {r.taskId ? (
          <a href={`#task-${r.taskId}`} className={btnCls("primary")}>
            Décider
          </a>
        ) : null}
        {href ? (
          <Link href={href} className={btnCls()}>
            {orderLinkWord(r.channel)}
          </Link>
        ) : null}
      </div>
    </li>
  );
}

export default function SavTodayPage() {
  const [data, setData] = useState<Today | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allLate, setAllLate] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await savApi<Today>("/api/sav/today"));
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

  const replaceTask = (item: SavTaskRow) =>
    setData((d) => {
      if (!d) return d;
      const keep = (list: SavTaskRow[]) => (item.status === "OPEN" ? list.map((x) => (x.id === item.id ? item : x)) : list.filter((x) => x.id !== item.id));
      const tasks = keep(d.tasks);
      const lostParcels = keep(d.lostParcels);
      const returns = item.status === "OPEN" ? d.returns : d.returns.filter((r) => r.taskId !== item.id);
      return { ...d, tasks, lostParcels, returns, counts: { ...d.counts, tasks: tasks.length, lostParcels: lostParcels.length, returns: returns.length + (d.returnFiles?.length ?? 0) } };
    });
  const markInformed = async (unitId: string) => {
    try {
      await savApi("/api/sav/late", { unitId });
      setData((d) => (d ? { ...d, late: d.late.filter((u) => u.id !== unitId), counts: { ...d.counts, late: d.counts.late - 1 } } : d));
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const replaceRequest = (item: SavRequestRow) =>
    setData((d) => {
      if (!d) return d;
      const requests = item.status === "OPEN" ? d.requests.map((x) => (x.id === item.id ? item : x)) : d.requests.filter((x) => x.id !== item.id);
      return { ...d, requests, counts: { ...d.counts, requests: requests.length } };
    });

  const [tab, setTab] = useState<"retours" | "colis" | "demandes" | "retards" | "gorgias">("retours");
  const now = new Date();
  const late = data ? (allLate ? data.late : data.late.slice(0, 20)) : [];

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">SAV aujourd&apos;hui</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {TODAY.format(now)}
            {data ? ` · actualisé à ${TIME.format(new Date(data.at))}` : ""}. Ce que le service client a à faire, du plus urgent au plus récent.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/ops/retours/nouveau" className={btnCls("primary")}>
            Ouvrir un retour
          </Link>
          <AskTheo onSent={() => void load()} />
          <Link href="/sav/commande" className={btnCls()}>
            Fiche commande
          </Link>
          <Link href="/sav/assistant" className={btnCls()}>
            Assistant
          </Link>
          <Btn onClick={() => void load()}>Actualiser</Btn>
        </div>
      </div>

      {error ? <Banner tone="red">{error}</Banner> : null}
      {data === null && !error ? <div className="text-sm text-slate-500">Chargement…</div> : null}
      {data?.warnings.map((w) => (
        <Banner key={w} tone="amber">
          {w}
        </Banner>
      ))}

      {data ? (
        <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3 dark:border-slate-700" role="tablist">
          {(
            [
              ["retours", "Retours", data.counts.tasks + data.counts.returns, data.counts.tasks ? "amber" : "slate"],
              ["colis", "Colis bloqués", data.counts.lostParcels, "red"],
              ["demandes", "Demandes à Théo", data.counts.requests, "amber"],
              ["retards", "Livraisons en retard", data.counts.late, "red"],
              ["gorgias", data.gorgias.configured ? "Gorgias" : "Gorgias (pas branché)", data.counts.gorgias, "blue"],
            ] as const
          ).map(([key, label, count, tone]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition ${
                tab === key
                  ? "border-slate-900 bg-slate-900 text-white dark:border-[#55b3f3] dark:bg-[#55b3f3] dark:text-slate-950"
                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              }`}
            >
              {label}
              <span
                className={`min-w-[1.5rem] rounded-full px-1.5 text-center text-xs font-semibold leading-5 ${
                  count === 0 ? "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300" : tone === "red" ? "bg-red-500 text-white" : tone === "amber" ? "bg-amber-500 text-white" : tone === "blue" ? "bg-blue-500 text-white" : "bg-slate-500 text-white"
                }`}
              >
                {count}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {data ? (
        <>
          {tab === "retours" ? (
          <Section title="Retours à décider" count={data.tasks.length} hint="Une paire est revenue (scan à l'entrepôt ou carnet) : écrire ce que le client reçoit. Rien n'est remboursé d'ici." more={{ href: "/sav/taches", label: "Toutes les tâches" }}>
            {data.tasks.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun retour en attente de décision.</p> : null}
            <ul className="space-y-3">
              {data.tasks.map((t) => (
                <TaskItem key={t.id} item={t} gorgiasUrl={data.gorgiasLinks[t.id]} onChanged={replaceTask} onError={setError} />
              ))}
            </ul>
          </Section>
          ) : null}

          {tab === "colis" ? (
          <Section
            title="Colis bloqués"
            count={data.lostParcels.length}
            hint={`Colis partis sans nouveau scan de La Poste depuis ${data.lostParcelWatch.threshold} jours ouvrés (week-ends et fériés vaudois exclus). Une tâche par colis : chercher avec La Poste, prévenir le client si besoin. Aucun mail automatique.`}
            more={{ href: "/sav/taches", label: "Toutes les tâches" }}
          >
            <Banner tone={data.lostParcelWatch.tone}>{data.lostParcelWatch.text}</Banner>
            {data.lostParcels.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun colis bloqué.</p> : null}
            <ul className="space-y-3">
              {data.lostParcels.map((t) => (
                <TaskItem key={t.id} item={t} gorgiasUrl={data.gorgiasLinks[t.id]} onChanged={replaceTask} onError={setError} />
              ))}
            </ul>
          </Section>
          ) : null}

          {tab === "demandes" ? (
          <Section title="Demandes à Théo en attente" count={data.requests.length} hint="Pour ce que le SAV ne peut pas décider seul (geste commercial, remboursement, erreur à confirmer). La réponse revient ici et sur la fiche de la commande." more={{ href: "/sav/demandes", label: "Toutes les demandes" }}>
            {data.requests.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucune demande en attente.</p> : null}
            <ul className="space-y-4">
              {data.requests.map((r) => (
                <RequestItem key={r.id} item={r} admin={data.role === "admin"} onChanged={replaceRequest} onError={setError} />
              ))}
            </ul>
          </Section>
          ) : null}

          {tab === "retards" ? (
          <Section
            title="Livraisons en retard"
            count={data.late.length}
            hint="Paires que le client attend : promesse du fournisseur dépassée, achat pas arrivé après 10 jours, ou rien d'acheté après 3 jours. « Client prévenu » retire la ligne 7 jours ; elle revient si la paire n'est toujours pas là."
            more={{ href: "/ops/a-traiter", label: "À traiter (entrepôt)" }}
          >
            {data.late.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucune livraison en retard.</p> : null}
            <ul className="space-y-3">
              {late.map((u) => (
                <LateRow key={u.id} u={u} onHandled={(id) => void markInformed(id)} />
              ))}
            </ul>
            {data.late.length > 20 ? <Btn onClick={() => setAllLate((v) => !v)}>{allLate ? "Voir les 20 premières" : `Tout voir (${data.late.length})`}</Btn> : null}
          </Section>
          ) : null}

          {tab === "retours" ? (
          <Section
            title="Dossiers de retour ouverts"
            count={(data.returnFiles ?? []).length}
            hint="Retours ouverts par le client ou le SAV (Shopify, Decathlon). Les mêmes que dans Retours (SAV) et Retours (entrepôt). « Entrepôt » = pas encore arrivé ; « SAV » = arrivé ou dossier à remettre à plat."
            more={{ href: "/ops/retours", label: "Tous les retours" }}
          >
            {(data.returnFiles ?? []).length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun dossier ouvert.</p> : null}
            <ul className="space-y-3">
              {(data.returnFiles ?? []).map((r) => (
                <ReturnFileLine key={r.id} r={r} />
              ))}
            </ul>
          </Section>
          ) : null}

          {tab === "retours" ? (
          <Section title="Paires revenues sans dossier" count={data.returns.length} hint="Retours vus par l'entrepôt ou notés dans le carnet, pas encore décidés. « Décider » mène à la tâche." more={{ href: "/ops/retours", label: "Suivi des retours" }}>
            {data.returns.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun retour ouvert.</p> : null}
            <ul className="space-y-3">
              {data.returns.map((r) => (
                <ReturnLine key={r.key} r={r} />
              ))}
            </ul>
          </Section>
          ) : null}

          {tab === "gorgias" ? (
          <Section
            title="Gorgias"
            count={data.gorgias.tickets.length}
            hint={data.gorgias.configured ? "Tickets ouverts dans la boîte du service client, les plus récents d'abord. « Ouvrir » montre les messages et permet de répondre." : undefined}
            more={data.gorgias.configured ? { href: "/sav/gorgias", label: "Tous les tickets" } : undefined}
          >
            {!data.gorgias.configured ? <GorgiasNotConfigured missing={data.gorgias.missing ?? []} invalid={data.gorgias.invalid ?? []} /> : null}
            {data.gorgias.error ? <Banner tone="red">{data.gorgias.error}</Banner> : null}
            {data.gorgias.configured && !data.gorgias.error && data.gorgias.tickets.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun ticket ouvert.</p> : null}
            <ul className="space-y-2">
              {data.gorgias.tickets.map((t) => (
                <GorgiasTicketRow key={t.id} t={t} openHref={`/sav/gorgias?ticket=${t.id}`} />
              ))}
            </ul>
          </Section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
