"use client";

import { useEffect, useState } from "react";

/** Reads a JSON endpoint now and every `everyMs`; keeps the last good answer, says why the last read failed. */
export function usePoll<T>(url: string, everyMs: number): { data: T | null; error: string | null } {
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
