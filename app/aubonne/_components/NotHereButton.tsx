"use client";

import { useState } from "react";

/** « Pas dispo » : the store has no such pair. The auto buyer may buy it on StockX. */
export function NotHereButton({ lineId, onDone }: { lineId: string; onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/aubonne/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lineId, answer: "no" }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !json.ok) {
        setMsg(json.error ?? "Enregistrement impossible.");
        return;
      }
      onDone?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" onClick={send} disabled={busy} className="rounded border px-3 py-1 text-sm disabled:opacity-50">
        Pas dispo
      </button>
      {msg ? <span className="text-xs text-red-600">{msg}</span> : null}
    </span>
  );
}
