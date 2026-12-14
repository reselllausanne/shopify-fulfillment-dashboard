"use client";

import { useState } from "react";
import { Chip } from "@/app/sav/_components/ui";
import type { PostAlertReport } from "@/lib/lostParcel/postAlerts";
import { POST_ALERT_LABEL, type PostAlertKind } from "@/lib/lostParcel/postAlertRules";

const KINDS: PostAlertKind[] = ["RETURNED", "STUCK", "PICKUP", "NOT_POSTED"];
const FIRST = 15;

/** Parcels already sent that need a person, among the problems; nothing is shown when all of them move. */
export function PostAlerts({ report, error }: { report: PostAlertReport | null; error: string | null }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (!error && !report?.alerts.length) return null;
  return (
    <div className="space-y-2 rounded-lg border border-red-200 bg-red-50/60 p-3 text-sm dark:border-red-900 dark:bg-red-950/30">
      <div className="font-semibold text-red-800 dark:text-red-200">Colis envoyés par La Poste{report ? ` : ${report.alerts.length} à suivre` : ""}</div>
      {error ? <p className="text-red-700 dark:text-red-300">Suivi La Poste illisible : {error}</p> : null}
      {KINDS.map((kind) => {
        const list = report?.alerts.filter((a) => a.kind === kind) ?? [];
        if (list.length === 0) return null;
        return (
          <details key={kind} className="rounded-md border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
              <Chip tone={kind === "RETURNED" || kind === "STUCK" ? "red" : "amber"}>{list.length}</Chip>
              <span className="font-medium text-slate-900 dark:text-slate-100">{POST_ALERT_LABEL[kind]}</span>
            </summary>
            <ul className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-slate-800 dark:border-slate-800">
              {(open[kind] ? list : list.slice(0, FIRST)).map((a) => (
                <li key={a.trackingNumber} className="flex flex-wrap items-baseline gap-x-3 px-3 py-1.5">
                  <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{a.orderName}</span>
                  <span className="min-w-0 flex-1 text-slate-700 dark:text-slate-300">
                    {a.text} · depuis {a.days} j ouvrés
                  </span>
                  <a href={a.trackingUrl} target="_blank" rel="noreferrer" className="font-mono text-xs underline">
                    {a.trackingNumber}
                  </a>
                </li>
              ))}
            </ul>
            {list.length > FIRST ? (
              <button type="button" className="px-3 py-2 text-xs font-medium underline" onClick={() => setOpen({ ...open, [kind]: !open[kind] })}>
                {open[kind] ? "Réduire" : `Tout voir (${list.length})`}
              </button>
            ) : null}
          </details>
        );
      })}
    </div>
  );
}
