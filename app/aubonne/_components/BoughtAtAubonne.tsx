"use client";

import { useState } from "react";

/** Type the price paid in the store, one click: linked to the order, the auto buyer leaves it. */
export function BoughtAtAubonne({ lineId }: { lineId: string }) {
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const value = Number(price.replace(",", "."));
  const ready = Number.isFinite(value) && value > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/aubonne/bought", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lineId, priceChf: value }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      setResult(json.ok ? { ok: true, text: json.message ?? "Enregistré." } : { ok: false, text: json.error ?? `Échec (${res.status}).` });
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : "Échec." });
    } finally {
      setBusy(false);
    }
  };

  if (result?.ok) return <p className="max-w-xs text-sm font-medium text-emerald-500">✓ {result.text}</p>;
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <input
        inputMode="decimal"
        aria-label="Prix payé en CHF"
        placeholder="Prix payé"
        value={price}
        onChange={(e) => setPrice(e.target.value)}
        className="h-9 w-24 rounded border border-zinc-500/50 bg-transparent px-2 text-sm"
      />
      <button type="submit" disabled={!ready || busy} className="h-9 whitespace-nowrap rounded bg-emerald-600 px-3 text-sm font-medium text-white disabled:opacity-40">
        {busy ? "Enregistrement…" : "Acheté à Aubonne"}
      </button>
      {result ? <span className="max-w-xs text-xs text-red-500">{result.text}</span> : null}
    </form>
  );
}
