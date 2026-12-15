"use client";

import type { ReactNode } from "react";
import { agreementTerms } from "@/lib/sav/actionRules";
import type { SavRequestRow, SavRequestStatus } from "@/lib/sav/requests";

/** JSON call to the SAV endpoints: returns the payload, throws the server's sentence on failure. */
export async function savApi<T>(url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("Pas de réponse du serveur : vérifier la connexion et réessayer.");
  }
  if (res.status === 401) throw new Error("Session expirée : se reconnecter.");
  const json = (await res.json().catch(() => null)) as ({ ok?: boolean; error?: string } & T) | null;
  if (!json || json.ok === false || !res.ok) throw new Error(json?.error || "Le serveur a répondu par une erreur : réessayer.");
  return json;
}

type Tone = "green" | "amber" | "red" | "slate" | "blue";
const TONES: Record<Tone, string> = {
  green: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  amber: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200",
  red: "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200",
  slate: "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200",
  blue: "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-200",
};

export function Chip({ tone = "slate", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>{children}</span>;
}

export function Banner({ tone = "slate", children }: { tone?: Tone; children: ReactNode }) {
  return <div className={`rounded-lg border px-3 py-2 text-sm ${TONES[tone]}`}>{children}</div>;
}

const BTN = {
  primary: "bg-slate-900 text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white",
  plain: "border border-slate-300 bg-white text-slate-800 hover:border-slate-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100",
  danger: "bg-red-600 text-white hover:bg-red-500",
};
export const btnCls = (variant: keyof typeof BTN = "plain") =>
  `inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${BTN[variant]}`;

export function Btn({ variant = "plain", busy, disabled, onClick, children, type = "button" }: { variant?: keyof typeof BTN; busy?: boolean; disabled?: boolean; onClick?: () => void; children: ReactNode; type?: "button" | "submit" }) {
  return (
    <button type={type} className={btnCls(variant)} disabled={disabled || busy} onClick={onClick}>
      {busy ? "…" : children}
    </button>
  );
}

export const fieldCls =
  "w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-slate-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";

export const cardCls = "rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900";

const DATE = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const DATE_TIME = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const valid = (iso: string | null | undefined) => (iso && !Number.isNaN(new Date(iso).getTime()) ? new Date(iso) : null);
export const fmtDay = (iso: string | null | undefined) => {
  const d = valid(iso);
  return d ? DATE.format(d) : "";
};
export const fmtDayTime = (iso: string | null | undefined) => {
  const d = valid(iso);
  return d ? DATE_TIME.format(d) : "";
};
export const fmtMoney = (amount: number, currency = "CHF") => `${amount.toFixed(2)} ${currency}`;

export const REQUEST_STATUS: Record<SavRequestStatus, { label: string; tone: Tone }> = {
  OPEN: { label: "En attente de réponse", tone: "amber" },
  APPROVED: { label: "Accordé", tone: "green" },
  REFUSED: { label: "Refusé", tone: "red" },
  WITHDRAWN: { label: "Retirée", tone: "slate" },
};

export const WHO: Record<string, string> = { admin: "Théo", sav: "SAV", logistics: "Entrepôt", "suivi-colis": "Suivi des colis" };

/** One question and its answer, as shown on the order file and in the list. */
export function RequestLine({ item, currency, children }: { item: SavRequestRow; currency?: string; children?: ReactNode }) {
  const s = REQUEST_STATUS[item.status];
  const terms = agreementTerms(item, currency);
  return (
    <div className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={s.tone}>{s.label}</Chip>
        {item.urgent && item.status === "OPEN" ? <Chip tone="red">Urgent</Chip> : null}
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {WHO[item.askedBy] ?? item.askedBy}, {fmtDayTime(item.createdAt)}
        </span>
      </div>
      <p className="mt-1 whitespace-pre-wrap text-slate-900 dark:text-slate-100">{item.text}</p>
      {/* The amount and the choice an agreement covers are the ones recorded, whatever the text says. */}
      {terms ? <p className="mt-1 text-xs font-medium text-slate-700 dark:text-slate-200">{terms}</p> : null}
      {item.status !== "OPEN" && (item.answer || item.answeredAt) ? (
        <p className="mt-1 whitespace-pre-wrap text-slate-600 dark:text-slate-300">
          <span className="font-medium">{WHO[item.answeredBy ?? ""] ?? item.answeredBy ?? "Réponse"}</span>, {fmtDayTime(item.answeredAt)}
          {item.answer ? ` : ${item.answer}` : ""}
        </p>
      ) : null}
      {children ? <div className="mt-2 flex flex-wrap gap-2">{children}</div> : null}
    </div>
  );
}
