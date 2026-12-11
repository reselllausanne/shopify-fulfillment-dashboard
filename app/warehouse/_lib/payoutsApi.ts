"use client";

import { useEffect, useState } from "react";
import { WhError } from "./api";
import { fmtMoney } from "./format";

/** Client of the staff payouts API (`/api/partner-payouts/...`). Same envelope and error type as the warehouse client. */

type Query = Record<string, string | number | boolean | null | undefined>;

function url(path: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return `/api/partner-payouts/${path.replace(/^\/+/, "")}${qs ? `?${qs}` : ""}`;
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown, query?: Query): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url(path, query), {
      method,
      headers: method === "GET" ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch {
    throw new WhError("NETWORK", "Connexion perdue.", 0, null, true);
  }
  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (res.ok && payload?.ok === true) return payload.data as T;
  const error = payload?.ok === false ? payload.error : null;
  if (!error) throw new WhError(res.status === 401 || res.status === 403 ? "UNAUTHORIZED" : "HTTP_ERROR", res.status === 401 || res.status === 403 ? "Session expirée : reconnectez-vous." : `Réponse inattendue du serveur (${res.status}).`, res.status);
  throw new WhError(String(error.code ?? "ERROR"), String(error.message ?? "Erreur."), res.status, error.details ?? null);
}

export const payGet = <T,>(path: string, query?: Query) => request<T>("GET", path, undefined, query);
export const payPost = <T,>(path: string, body?: unknown) => request<T>("POST", path, body);

/** Rappen (integer) as "CHF 1'234.50". */
export const rp = (rappen: number | null | undefined): string => (rappen === null || rappen === undefined ? "—" : fmtMoney(rappen / 100));
/** Same without the currency, for table cells. */
export const rpNum = (rappen: number | null | undefined): string => (rappen === null || rappen === undefined ? "—" : fmtMoney(rappen / 100, ""));

/** Hands a text file to the browser (the bank file, the CSV). */
export function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export const newKey = (prefix: string): string => `${prefix}-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

/** Is the treasury open for this person? `null` while unknown. One question, asked once; the server says yes only to an admin while PARTNER_PAYOUTS is on. */
export function usePayoutsEnabled(active: boolean): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    payGet<{ enabled: boolean }>("status")
      .then((r) => live && setEnabled(r.enabled === true))
      .catch(() => live && setEnabled(false));
    return () => {
      live = false;
    };
  }, [active]);
  return enabled;
}
