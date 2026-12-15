"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

const ERRORS: Record<string, string> = {
  config: "Les identifiants Google ne sont pas chargés sur ce serveur.",
  google: "Google a refusé la connexion. Si la page Google parle de redirect_uri, ajoute cette adresse dans le client OAuth Cloud : https://solution.resell-lausanne.ch/api/warehouse/auth/google/callback",
  state: "La connexion a expiré. Recommence.",
  denied: "Ce compte Google est désactivé.",
};

function LoginInner() {
  const params = useSearchParams();
  const next = params.get("next") || "/warehouse";
  const error = ERRORS[params.get("error") ?? ""] ?? null;
  const href = `/api/warehouse/auth/google/start?next=${encodeURIComponent(next)}`;
  return (
    <div className="flex min-h-[70vh] items-center justify-center px-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate-500">Entrepôt</p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-900 dark:text-slate-100">Qui scanne ?</h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">Connecte-toi avec ton compte Google. Chaque réception et chaque rangement sera à ce nom.</p>
        {error ? <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p> : null}
        <a
          href={href}
          className="mt-6 inline-flex min-h-[52px] w-full items-center justify-center gap-3 rounded-xl border border-slate-300 bg-white px-4 text-base font-semibold text-slate-900 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-950 dark:text-slate-100 dark:hover:bg-slate-800"
        >
          <svg viewBox="0 0 48 48" className="h-5 w-5" aria-hidden>
            <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z" />
            <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 16 19 12 24 12c3.1 0 5.8 1.2 8 3.1l5.7-5.7C34.2 6.1 29.4 4 24 4 16.3 4 9.6 8.3 6.3 14.7z" />
            <path fill="#4CAF50" d="M24 44c5.2 0 10-2 13.6-5.2l-6.3-5.3C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
            <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-1.1 3.2-3.5 5.7-6.7 7.1l.1.1 6.3 5.3C36.9 41.4 44 36 44 24c0-1.2-.1-2.3-.4-3.5z" />
          </svg>
          Continuer avec Google
        </a>
      </div>
    </div>
  );
}

export default function WarehouseLoginPage() {
  return (
    <Suspense>
      <LoginInner />
    </Suspense>
  );
}
