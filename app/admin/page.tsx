"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { AdminSummary } from "@/app/api/admin/summary/route";

type Tile = { label: string; hint: string; href: string; value: number | null | undefined; urgent?: boolean };

const SUMMARY_EVERY_MS = 120_000;
// « À traiter » is the queue the console already builds (api/ops/tasks): read rarely from here.
const TASKS_EVERY_MS = 300_000;

function usePoll<T>(url: string, everyMs: number): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        const json = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: string }) | null;
        if (cancelled) return;
        if (!res.ok || !json || json.ok === false) setError(json?.error || `Échec (${res.status}).`);
        else {
          setData(json);
          setError(null);
        }
      } catch {
        if (!cancelled) setError("Connexion perdue.");
      }
    };
    void load();
    const timer = setInterval(load, everyMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [url, everyMs]);
  return { data, error };
}

function TileCard({ t }: { t: Tile }) {
  const n = t.value;
  const waiting = typeof n === "number" && n > 0;
  return (
    <Link
      href={t.href}
      className={`flex flex-col justify-between rounded-xl border bg-white p-4 transition hover:shadow-md dark:bg-slate-900 ${
        waiting && t.urgent ? "border-amber-300 dark:border-amber-700" : "border-slate-200 dark:border-slate-800"
      }`}
    >
      <div className="text-sm font-medium text-slate-700 dark:text-slate-200">{t.label}</div>
      <div className={`mt-2 text-3xl font-semibold tabular-nums ${waiting ? (t.urgent ? "text-amber-600 dark:text-amber-400" : "text-slate-900 dark:text-slate-100") : "text-slate-300 dark:text-slate-600"}`}>
        {n === undefined ? "…" : n === null ? "–" : n}
      </div>
      <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{t.hint}</div>
    </Link>
  );
}

function Block({ title, tiles }: { title: string; tiles: Tile[] }) {
  return (
    <section>
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map((t) => (
          <TileCard key={t.label} t={t} />
        ))}
      </div>
    </section>
  );
}

/** The owner's home: what waits for a decision and what is being bought, one number and one link each. */
export default function AdminHomePage() {
  const summary = usePoll<AdminSummary>("/api/admin/summary", SUMMARY_EVERY_MS);
  const tasks = usePoll<{ counts?: { open?: number } }>("/api/ops/tasks", TASKS_EVERY_MS);
  const s = summary.data;
  const v = (pick: (x: AdminSummary) => number | null): number | null | undefined => (s ? pick(s) : summary.error ? null : undefined);
  const toProcess = tasks.data ? (tasks.data.counts?.open ?? null) : tasks.error ? null : undefined;

  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-slate-50 dark:bg-slate-950">
      <div className="mx-auto max-w-[1400px] space-y-6 px-4 py-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">Admin</h1>
          <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">
            Les cas à résoudre et les achats. Les anciens écrans sont dans le menu « Legacy ».
          </p>
        </div>
        {summary.error ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
            Chiffres indisponibles : {summary.error}
          </div>
        ) : null}
        <Block
          title="Cas à résoudre"
          tiles={[
            { label: "Demandes à Théo", hint: "Questions du SAV en attente de réponse", href: "/sav/demandes", value: v((x) => x.requests), urgent: true },
            { label: "Tâches SAV ouvertes", hint: "Retours à décider et autres tâches", href: "/sav/taches", value: v((x) => x.savTasks) },
            { label: "Colis bloqués", hint: "Aucun nouveau scan du transporteur", href: "/sav", value: v((x) => x.lostParcels), urgent: true },
            { label: "Retours à rembourser", hint: "Retours contrôlés, remboursement à faire", href: "/ops/retours", value: v((x) => x.refunds), urgent: true },
            { label: "Problèmes de routage Galaxus", hint: "Lignes Galaxus sans fournisseur", href: "/galaxus/routing-issues", value: v((x) => x.routingIssues) },
          ]}
        />
        <Block
          title="Achats"
          tiles={[
            { label: "Paires à acheter", hint: "Commandes client sans achat, meilleure source", href: "/admin/achats", value: v((x) => x.toBuy) },
            { label: "Commandes fournisseur ouvertes", hint: "Brouillon, commandée, payée ou en route", href: "/admin/fournisseurs", value: v((x) => x.supplierOrders) },
          ]}
        />
        <Block
          title="Commandes"
          tiles={[{ label: "Commandes à traiter", hint: "La file « À traiter »", href: "/ops/a-traiter", value: toProcess, urgent: true }]}
        />
        {s ? <p className="text-xs text-slate-400">Mis à jour {new Date(s.at).toLocaleTimeString("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" })}, rafraîchi toutes les 2 minutes.</p> : null}
      </div>
    </div>
  );
}
