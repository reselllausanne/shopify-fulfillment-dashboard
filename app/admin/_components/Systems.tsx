"use client";

import Link from "next/link";
import { useState } from "react";
import type { SystemsAnswer } from "@/app/api/admin/systems/route";
import type { SystemCheck, SystemTone } from "@/lib/admin/systems";
import { cardCls } from "@/app/sav/_components/ui";
import { usePoll } from "./usePoll";

/**
 * « Systèmes » : what runs by itself and what stopped. Anything not green is always listed, one line each, with
 * the plain fact and where to go. When everything is green the block is one quiet line; the full list opens on
 * demand so the owner can still see each system was checked.
 */

const EVERY_MS = 60_000;
const TIME = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });

const DOT: Record<SystemTone, string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  bad: "bg-red-500",
  off: "bg-slate-400",
  unknown: "bg-slate-300 dark:bg-slate-600",
};

const WORD: Record<SystemTone, string> = { ok: "en ordre", warn: "à surveiller", bad: "en panne", off: "éteint", unknown: "inconnu" };

function Row({ c }: { c: SystemCheck }) {
  return (
    <li className="flex items-start gap-3 py-1.5">
      <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${DOT[c.tone]}`} aria-label={WORD[c.tone]} />
      <div className="min-w-0 flex-1 text-sm">
        <span className="font-medium text-slate-900 dark:text-slate-100">{c.label}</span>
        <span className="text-slate-600 dark:text-slate-300"> · {c.fact}</span>
      </div>
      {c.href ? (
        <Link href={c.href} className="shrink-0 text-xs font-medium text-slate-700 hover:underline dark:text-slate-200">
          Ouvrir →
        </Link>
      ) : null}
    </li>
  );
}

export function Systems() {
  const { data, error } = usePoll<SystemsAnswer>("/api/admin/systems", EVERY_MS);
  const [open, setOpen] = useState(false);
  const checks = data?.checks ?? [];
  const attention = checks.filter((c) => c.tone === "bad" || c.tone === "warn");
  const quiet = checks.filter((c) => c.tone !== "bad" && c.tone !== "warn");
  const bad = attention.filter((c) => c.tone === "bad").length;
  const at = data?.at ? TIME.format(new Date(data.at)) : null;

  return (
    <section className={`${cardCls} space-y-2`} aria-label="Systèmes">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
          Systèmes{" "}
          {data ? (
            <span className={`text-sm font-normal ${bad ? "text-red-600 dark:text-red-400" : attention.length ? "text-amber-700 dark:text-amber-400" : "text-slate-500 dark:text-slate-400"}`}>
              · {attention.length === 0 ? `tout tourne (${checks.length} contrôles)` : `${attention.length} à regarder sur ${checks.length}`}
            </span>
          ) : null}
        </h2>
        <div className="flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
          {at ? <span>contrôle de {at}</span> : null}
          {quiet.length ? (
            <button type="button" onClick={() => setOpen((o) => !o)} className="font-medium text-slate-700 hover:underline dark:text-slate-200">
              {open ? "Masquer le détail" : `Voir les ${quiet.length} autres`}
            </button>
          ) : null}
        </div>
      </div>
      {error ? <p className="text-sm text-red-600 dark:text-red-400">Contrôle impossible : {String(error)}</p> : null}
      {!data && !error ? <p className="text-sm text-slate-500 dark:text-slate-400">Contrôle en cours…</p> : null}
      {attention.length ? (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {attention.map((c) => (
            <Row key={c.key} c={c} />
          ))}
        </ul>
      ) : null}
      {open && quiet.length ? (
        <ul className="divide-y divide-slate-100 border-t border-slate-200 pt-1 dark:divide-slate-800 dark:border-slate-700">
          {quiet.map((c) => (
            <Row key={c.key} c={c} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
