"use client";

import { useState } from "react";
import { Banner, Btn, Chip } from "@/app/sav/_components/ui";
import type { PortalSummary } from "@/lib/galaxus/portalReports";

const AT = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const TODAY = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });

/** Differences shown per group before « tout voir ». */
const FIRST = 15;

/**
 * The daily comparison with the Galaxus supplier portal: what Galaxus still expects against what our base says.
 * Zero difference = up to date. The two exports are dropped here until the portal is read by itself.
 */
export function GalaxusPortal({ summary, error, onChanged }: { summary: PortalSummary | null; error: string | null; onChanged: (s: PortalSummary) => void }) {
  const [notSent, setNotSent] = useState<File | null>(null);
  const [notDelivered, setNotDelivered] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const send = async () => {
    if (!notSent || !notDelivered) return;
    setBusy(true);
    setFailure(null);
    try {
      const form = new FormData();
      form.set("notSent", notSent);
      form.set("notDelivered", notDelivered);
      const res = await fetch("/api/admin/galaxus-portal", { method: "POST", body: form });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; summary?: PortalSummary };
      if (!res.ok || !json.ok || !json.summary) throw new Error(json.error || `Échec (${res.status}).`);
      onChanged(json.summary);
      setNotSent(null);
      setNotDelivered(null);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const stale = !summary || summary.day !== TODAY();
  const fileCls = "block w-full text-sm text-slate-700 file:mr-3 file:rounded-lg file:border file:border-slate-300 file:bg-white file:px-3 file:py-1.5 file:text-sm dark:text-slate-200 dark:file:border-slate-600 dark:file:bg-slate-900 dark:file:text-slate-200";

  return (
    <div className="space-y-3">
      {error ? <Banner tone="red">Comparaison indisponible : {error}</Banner> : null}
      {summary ? (
        <p className="text-sm text-slate-700 dark:text-slate-300">
          Exports du {summary.day}, comparés le {AT.format(new Date(summary.at))} : {summary.exportPositions.notDelivered} positions ouvertes chez Galaxus ({summary.exportPositions.orders} commandes) contre {summary.ours.openOrders} commandes ouvertes chez nous. {summary.ok} lignes identiques,{" "}
          <span className={summary.differences ? "font-semibold text-red-700 dark:text-red-300" : "font-semibold text-emerald-700 dark:text-emerald-300"}>{summary.differences} différence{summary.differences > 1 ? "s" : ""}</span>.
        </p>
      ) : (
        <p className="text-sm text-slate-600 dark:text-slate-300">Aucune comparaison encore : déposer les deux exports du portail ci-dessous.</p>
      )}
      {stale ? <Banner tone="amber">Pas encore d&apos;export aujourd&apos;hui : la liste ci-dessous peut être dépassée.</Banner> : null}

      {summary?.groups.map((g) => {
        const all = open[g.key] ? g.diffs : g.diffs.slice(0, FIRST);
        return (
          <div key={g.key} className="rounded-lg border border-slate-200 dark:border-slate-700">
            <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
              <Chip tone={g.tone}>{g.diffs.length}</Chip>
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">{g.title}</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">{g.hint}</span>
            </div>
            <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
              {all.map((d, i) => (
                <li key={`${d.order}-${d.gtin}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5">
                  <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{d.order}</span>
                  {d.orderNumber && d.orderNumber !== d.order ? <span className="font-mono text-xs text-slate-500">n° {d.orderNumber}</span> : null}
                  {d.direct != null ? <Chip>{d.direct ? "Directe" : "Entrepôt"}</Chip> : null}
                  <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-300">{d.product ?? d.gtin}</span>
                  <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
                    {[d.product ? d.gtin : null, `qté ${d.qty}`, d.shipped != null ? `expédiée ${d.shipped}` : null, d.galaxusOpen != null && d.shipped != null ? `Galaxus attend ${d.galaxusOpen}` : null, d.purchase ? `achat ${d.purchase}${d.purchaseStatus ? ` (${d.purchaseStatus})` : ""}` : null, d.awb ? `colis ${d.awb}` : null, d.note].filter(Boolean).join(" · ")}
                  </span>
                </li>
              ))}
            </ul>
            {g.diffs.length > FIRST ? (
              <div className="px-3 py-2">
                <Btn onClick={() => setOpen({ ...open, [g.key]: !open[g.key] })}>{open[g.key] ? "Réduire" : `Tout voir (${g.diffs.length})`}</Btn>
              </div>
            ) : null}
          </div>
        );
      })}
      {summary && summary.toCancel > 0 ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">{summary.toCancel} commande(s) entièrement annulées chez Galaxus peuvent être fermées chez nous d&apos;un coup (script de rapprochement avec --live), sur ton accord.</p>
      ) : null}

      <div className="rounded-lg border border-dashed border-slate-300 p-3 dark:border-slate-600">
        <p className="mb-2 text-sm font-medium text-slate-900 dark:text-slate-100">Déposer les exports du jour</p>
        <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">Portail fournisseur Galaxus → Item management : « not sent positions » et « not delivered positions », en CSV. Rien n&apos;est écrit dans la base ni envoyé à Galaxus.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Not sent positions
            <input type="file" accept=".csv,text/csv" className={`mt-1 ${fileCls}`} onChange={(e) => setNotSent(e.target.files?.[0] ?? null)} />
          </label>
          <label className="text-xs font-semibold text-slate-600 dark:text-slate-300">
            Not delivered positions
            <input type="file" accept=".csv,text/csv" className={`mt-1 ${fileCls}`} onChange={(e) => setNotDelivered(e.target.files?.[0] ?? null)} />
          </label>
        </div>
        {failure ? (
          <div className="mt-2">
            <Banner tone="red">{failure}</Banner>
          </div>
        ) : null}
        <div className="mt-3">
          <Btn variant="primary" busy={busy} disabled={!notSent || !notDelivered} onClick={() => void send()}>
            Comparer avec notre base
          </Btn>
        </div>
      </div>
    </div>
  );
}
