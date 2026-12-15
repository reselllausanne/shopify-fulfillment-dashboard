"use client";

import { useState } from "react";
import { Chip } from "@/app/sav/_components/ui";
import type { PortalStatus } from "@/lib/galaxus/portalDownload";
import type { PortalSummary } from "@/lib/galaxus/portalReports";

const TODAY = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" });
const FIRST = 15;

/**
 * The differences between the Galaxus supplier portal (downloaded every morning) and our base, among the
 * problems: nothing is shown when they agree and the download works.
 */
export function GalaxusPortalProblems({ summary, status }: { summary: PortalSummary | null; status: PortalStatus | null }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const failing = status?.error ?? null;
  const stale = summary ? summary.day !== TODAY() : false;
  const closed = summary?.closed && summary.closed.lines > 0 ? summary.closed : null;
  if (!failing && !closed && !summary?.closeSkipped && (!summary || summary.differences === 0)) return null;

  return (
    <div className="space-y-2 rounded-lg border border-red-200 bg-red-50/60 p-3 text-sm dark:border-red-900 dark:bg-red-950/30">
      <div className="font-semibold text-red-800 dark:text-red-200">
        Portail Galaxus{summary && summary.differences ? ` : ${summary.differences} écart${summary.differences > 1 ? "s" : ""} avec notre base` : ""}
        <span className="ml-2 font-normal text-slate-600 dark:text-slate-300">{summary ? `liste du ${summary.day}${stale ? " (pas celle d'aujourd'hui)" : ""}` : ""}</span>
      </div>
      {closed ? (
        <p className="text-slate-700 dark:text-slate-300">
          {closed.lines} position{closed.lines > 1 ? "s" : ""} fermée{closed.lines > 1 ? "s" : ""} automatiquement chez nous (Galaxus ne les attend plus){closed.orders ? `, dont ${closed.orders} commande${closed.orders > 1 ? "s" : ""} annulée${closed.orders > 1 ? "s" : ""}` : ""}.
        </p>
      ) : null}
      {summary?.closeSkipped ? <p className="text-red-700 dark:text-red-300">Fermeture automatique retenue : {summary.closeSkipped}.</p> : null}
      {failing ? <p className="text-red-700 dark:text-red-300">{status?.sessionExpired ? "Téléchargement arrêté : la session du portail Galaxus a expiré, à recopier depuis le navigateur." : `Téléchargement en échec : ${failing}`}</p> : null}
      {summary?.groups.map((g) => {
        const shown = open[g.key] ? g.diffs : g.diffs.slice(0, FIRST);
        return (
          <details key={g.key} className="rounded-md border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
              <Chip tone={g.tone}>{g.diffs.length}</Chip>
              <span className="font-medium text-slate-900 dark:text-slate-100">{g.title}</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">{g.hint}</span>
            </summary>
            <ul className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-800 dark:border-slate-800">
              {shown.map((d, i) => (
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
              <button type="button" className="px-3 py-2 text-xs font-medium text-slate-700 underline dark:text-slate-200" onClick={() => setOpen({ ...open, [g.key]: !open[g.key] })}>
                {open[g.key] ? "Réduire" : `Tout voir (${g.diffs.length})`}
              </button>
            ) : null}
          </details>
        );
      })}
    </div>
  );
}
