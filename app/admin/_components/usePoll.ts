"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Reads a JSON endpoint now and every `everyMs`; keeps the last good answer, says why the last read failed.
 * `reload` reads again at once with `fresh=1`, past the server's cache.
 */
export function usePoll<T>(url: string, everyMs: number): { data: T | null; error: string | null; reload: () => void } {
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(asked ? `${url}${url.includes("?") ? "&" : "?"}fresh=1` : url, { cache: "no-store" });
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
  }, [url, everyMs, asked]);
  return { data, error, reload };
}
