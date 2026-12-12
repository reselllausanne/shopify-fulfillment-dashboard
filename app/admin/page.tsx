"use client";

import Link from "next/link";
import { Fragment, useMemo, useState } from "react";
import { Todo } from "@/app/warehouse/orders/Todo";
import type { OpenOrdersAnswer } from "@/app/api/admin/open-orders/route";
import type { AdminSummary } from "@/app/api/admin/summary/route";
import { OPEN_STAGE_LABEL, type OpenOrderRow, type OpenStage } from "@/lib/admin/openOrderStages";
import { usePoll } from "./_components/usePoll";

const EVERY_MS = 120_000;
const STAGES: OpenStage[] = ["PROBLEM", "TO_BUY", "BOUGHT", "IN_TRANSIT", "TO_PACK", "SHIPPED"];
const STAGE_TONE: Record<OpenStage, string> = {
  PROBLEM: "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300",
  TO_BUY: "bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300",
  BOUGHT: "bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300",
  IN_TRANSIT: "bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300",
  TO_PACK: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
  SHIPPED: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
};

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: "Europe/Zurich" });

/** The counters of the old summary, in one line above the table (one cheap request, cached on the server). */
function Counters({ s }: { s: AdminSummary | null }) {
  if (!s) return null;
  const items: { label: string; href: string; n: number | null }[] = [
    { label: "demandes à Théo", href: "/sav/demandes", n: s.requests },
    { label: "tâches SAV", href: "/sav/taches", n: s.savTasks },
    { label: "colis bloqués", href: "/sav", n: s.lostParcels },
    { label: "retours à rembourser", href: "/ops/retours", n: s.refunds },
    { label: "routage Galaxus", href: "/galaxus/routing-issues", n: s.routingIssues },
    { label: "commandes fournisseur", href: "/admin/fournisseurs", n: s.supplierOrders },
  ];
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-500 dark:text-slate-400">
      {items.map((i) => (
        <Link key={i.label} href={i.href} className="hover:text-slate-900 hover:underline dark:hover:text-white">
          <span className={`font-semibold tabular-nums ${i.n ? "text-slate-900 dark:text-slate-100" : ""}`}>{i.n ?? "–"}</span> {i.label}
        </Link>
      ))}
    </div>
  );
}

/** The owner's home: every open order, all channels, one row each, with where it stands. */
export default function OpenOrdersPage() {
  const orders = usePoll<Extract<OpenOrdersAnswer, { ok: true }>>("/api/admin/open-orders", EVERY_MS);
  const summary = usePoll<AdminSummary>("/api/admin/summary", EVERY_MS);
  const [channel, setChannel] = useState<string>("");
  const [stage, setStage] = useState<OpenStage | "">("");
  const [q, setQ] = useState("");
  /** The order whose pairs and fixes are unfolded under its row. */
  const [openKey, setOpenKey] = useState<string | null>(null);

  const rows = useMemo(() => orders.data?.rows ?? [], [orders.data]);
  const channels = useMemo(() => Array.from(new Map(rows.map((r) => [r.channel, r.channelLabel])).entries()), [rows]);
  const counts = useMemo(() => {
    const c: Partial<Record<OpenStage, number>> = {};
    // A late order counts as a problem AND under the step it is stuck at.
    for (const r of rows) {
      c[r.base] = (c[r.base] ?? 0) + 1;
      if (r.stage === "PROBLEM") c.PROBLEM = (c.PROBLEM ?? 0) + 1;
    }
    return c;
  }, [rows]);
  const shown = useMemo(() => {
    const text = q.trim().toLowerCase();
    return rows.filter(
      (r: OpenOrderRow) =>
        (!channel || r.channel === channel) &&
        (!stage || r.stage === stage || r.base === stage) &&
        (!text || r.orderName.toLowerCase().includes(text) || (r.galaxusRef ?? "").includes(text) || (r.customerName ?? "").toLowerCase().includes(text))
    );
  }, [rows, channel, stage, q]);

  const selectCls = "rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900";

  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-slate-50 dark:bg-slate-950">
      <div className="mx-auto max-w-[1400px] space-y-4 px-4 py-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">Commandes ouvertes</h1>
          <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
            Toutes les commandes pas encore livrées, Shopify, Galaxus et Decathlon, la plus en retard en haut. Les autres écrans sont dans « Legacy ».
          </p>
        </div>
        <Counters s={summary.data} />

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setStage("")} className={`rounded-full px-3 py-1 text-xs font-medium ${stage === "" ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950" : "bg-white text-slate-600 dark:bg-slate-900 dark:text-slate-300"}`}>
            Toutes · {rows.length}
          </button>
          {STAGES.map((s) => (
            <button key={s} type="button" onClick={() => setStage(stage === s ? "" : s)} className={`rounded-full px-3 py-1 text-xs font-medium ${stage === s ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950" : STAGE_TONE[s]}`}>
              {OPEN_STAGE_LABEL[s]} · {counts[s] ?? 0}
            </button>
          ))}
          <select value={channel} onChange={(e) => setChannel(e.target.value)} className={`ml-auto ${selectCls}`} aria-label="Canal">
            <option value="">Tous les canaux</option>
            {channels.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="N° de commande ou client" className={`w-56 ${selectCls}`} />
        </div>

        {orders.error ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">Liste indisponible : {orders.error}</div>
        ) : null}
        {orders.data?.truncated ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
            Liste coupée aux 5000 paires les plus anciennes : les commandes les plus récentes manquent.
          </div>
        ) : null}

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full text-sm">
            <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-400 dark:border-slate-800">
              <tr>
                <th className="px-3 py-2">Canal</th>
                <th className="px-3 py-2">Commande</th>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2 text-right">Articles</th>
                <th className="px-3 py-2">Étape</th>
                <th className="px-3 py-2 text-right">Âge</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {!orders.data && !orders.error ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-slate-400">
                    Chargement…
                  </td>
                </tr>
              ) : shown.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-slate-400">
                    Aucune commande ouverte{stage || channel || q ? " avec ces filtres" : ""}.
                  </td>
                </tr>
              ) : (
                shown.map((r) => (
                  <Fragment key={r.key}>
                  <tr className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                    <td className="whitespace-nowrap px-3 py-2 text-slate-600 dark:text-slate-300">{r.channelLabel}</td>
                    <td className="px-3 py-2">
                      <div className="font-mono font-medium text-slate-900 dark:text-slate-100">
                        {r.orderName}
                        {r.express ? <span className="ml-2 rounded bg-amber-100 px-1.5 text-[11px] font-sans text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">Express</span> : null}
                      </div>
                      {r.galaxusRef ? <div className="font-mono text-xs text-slate-500 dark:text-slate-400">Galaxus {r.galaxusRef}</div> : null}
                      {r.customerName ? <div className="text-xs text-slate-500 dark:text-slate-400">{r.customerName}</div> : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums text-slate-600 dark:text-slate-300">{fmtDate(r.orderedAt)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.items}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${STAGE_TONE[r.stage]}`} title={r.problem ?? undefined}>
                        {r.stageLabel}
                      </span>
                      {r.problem ? <div className="mt-0.5 max-w-md text-xs text-red-700 dark:text-red-300">{r.problem}</div> : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300">{r.ageDays} j</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <button type="button" aria-expanded={openKey === r.key} onClick={() => setOpenKey(openKey === r.key ? null : r.key)} className="mr-3 rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 dark:bg-[#55b3f3] dark:text-slate-950">
                        {openKey === r.key ? "Fermer" : "Régler"}
                      </button>
                      <Link href={r.detailHref} className="text-sm font-medium text-slate-700 hover:underline dark:text-slate-200">
                        Fiche client →
                      </Link>
                    </td>
                  </tr>
                  {openKey === r.key ? (
                    <tr className="border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
                      <td colSpan={7} className="p-3">
                        <Todo isAdmin only={{ channel: r.channel, orderRef: r.orderRef }} onChanged={orders.reload} />
                      </td>
                    </tr>
                  ) : null}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
        {orders.data ? (
          <p className="text-xs text-slate-400">
            {shown.length} sur {rows.length} commandes · boutiques lues {orders.data.readAt ? `à ${new Date(orders.data.readAt).toLocaleTimeString("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" })}` : "à l'instant"}, relues toutes seules.
          </p>
        ) : null}
      </div>
    </div>
  );
}
