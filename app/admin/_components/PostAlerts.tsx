"use client";

import { useState } from "react";
import { Chip } from "@/app/sav/_components/ui";
import type { PostEvent } from "@/app/api/admin/post-alerts/route";
import type { PostAlertReport, PostAlertRow } from "@/lib/lostParcel/postAlerts";
import { POST_ALERT_LABEL, type PostAlertKind } from "@/lib/lostParcel/postAlertRules";

export const POST_KINDS: PostAlertKind[] = ["RETURNED", "STUCK", "PICKUP", "NOT_POSTED", "NOT_HANDED_OVER"];
const SHORT: Record<PostAlertKind, string> = { RETURNED: "Colis retour", STUCK: "Bloqué en route", PICKUP: "Pas retiré", NOT_POSTED: "Jamais déposé", NOT_HANDED_OVER: "Pas scanné au départ" };
const FIRST = 30;
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("fr-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" }) : "";

/** The La Poste kinds as tabs of the problems, next to « En retard », « Sans suivi », « Trop ancienne ». */
export function postAlertTabs(report: PostAlertReport | null) {
  return POST_KINDS.map((kind) => ({
    id: `POST_${kind}`,
    label: SHORT[kind],
    count: report?.alerts.filter((a) => a.kind === kind).length ?? 0,
    tone: (kind === "RETURNED" || kind === "STUCK" ? "red" : "amber") as "red" | "amber",
  }));
}

/** One line; a click opens what La Poste says about the parcel, event by event. */
function Line({ a }: { a: PostAlertRow }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<PostEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setOpen(!open);
    if (open || events) return;
    try {
      const res = await fetch(`/api/admin/post-alerts?events=${encodeURIComponent(a.trackingNumber)}`, { cache: "no-store" });
      const d = await res.json();
      if (!d?.ok) throw new Error(d?.error ?? `Échec (${res.status}).`);
      setEvents(d.events as PostEvent[]);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <li>
      <button type="button" onClick={() => void toggle()} className="flex w-full flex-wrap items-baseline gap-x-3 px-4 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/40">
        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{a.orderName}</span>
        <span className="min-w-0 flex-1 text-sm text-slate-700 dark:text-slate-300">
          {a.text} · depuis {a.days} j ouvrés
        </span>
        <span className="font-mono text-xs text-slate-500">{a.trackingNumber}</span>
        <span className="text-xs text-slate-400">{open ? "▲" : "▼"}</span>
      </button>
      {open ? (
        <div className="space-y-1 border-t border-slate-100 bg-slate-50/60 px-4 py-2 text-xs dark:border-slate-800 dark:bg-slate-900/60">
          <div className="text-slate-600 dark:text-slate-300">
            {[a.channel, `parti le ${when(a.shippedAt)}`].join(" · ")} ·{" "}
            <a href={a.trackingUrl} target="_blank" rel="noreferrer" className="underline">
              suivi La Poste
            </a>
          </div>
          {error ? <div className="text-red-700 dark:text-red-300">Suivi illisible : {error}</div> : null}
          {!events && !error ? <div className="text-slate-500">Lecture du suivi…</div> : null}
          {events?.length === 0 ? <div className="text-slate-500">La Poste ne connaît pas ce numéro.</div> : null}
          {events?.length ? (
            <ol className="space-y-0.5">
              {events.map((e, i) => (
                <li key={i} className="flex gap-3">
                  <span className="w-24 shrink-0 tabular-nums text-slate-500">{when(e.at)}</span>
                  <span className="text-slate-800 dark:text-slate-200">{[e.text, e.place].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** The parcels of one La Poste kind, as a tab of the problems shows them. */
export function PostAlertList({ report, error, tab }: { report: PostAlertReport | null; error: string | null; tab: string }) {
  const [all, setAll] = useState(false);
  const kind = tab.replace(/^POST_/, "") as PostAlertKind;
  const list = report?.alerts.filter((a) => a.kind === kind) ?? [];
  return (
    <div className="pb-2">
      <div className="flex items-center gap-2 px-4 py-2 text-sm">
        <Chip tone={kind === "RETURNED" || kind === "STUCK" ? "red" : "amber"}>{list.length}</Chip>
        <span className="font-medium text-slate-900 dark:text-slate-100">{POST_ALERT_LABEL[kind]}</span>
        <span className="text-xs text-slate-500">Cliquer une ligne pour voir le suivi.</span>
      </div>
      {error ? <p className="px-4 text-sm text-red-700 dark:text-red-300">Suivi La Poste illisible : {error}</p> : null}
      <ul className="divide-y divide-slate-100 dark:divide-slate-800">
        {(all ? list : list.slice(0, FIRST)).map((a) => (
          <Line key={a.trackingNumber} a={a} />
        ))}
      </ul>
      {list.length > FIRST ? (
        <button type="button" className="px-4 py-2 text-xs font-medium underline" onClick={() => setAll(!all)}>
          {all ? "Réduire" : `Tout voir (${list.length})`}
        </button>
      ) : null}
    </div>
  );
}
