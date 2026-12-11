"use client";

import { useState } from "react";
import type { SavRequestRow } from "@/lib/sav/requests";
import { Banner, Btn, cardCls, fieldCls, savApi } from "./ui";

/** "Demander à Théo" from any list: the order number is filled in when the row has one, typed otherwise. */
export function AskTheo({ order = "", primary = false, label = "Demander à Théo", onSent }: { order?: string; primary?: boolean; label?: string; onSent?: (item: SavRequestRow) => void }) {
  const [open, setOpen] = useState(false);
  const [number, setNumber] = useState(order);
  const [text, setText] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const show = () => {
    setNumber(order);
    setText("");
    setUrgent(false);
    setError(null);
    setOpen(true);
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ item: SavRequestRow }>("/api/sav/requests", { order: number, text, urgent });
      setOpen(false);
      setSent(true);
      onSent?.(r.item);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Btn variant={primary ? "primary" : "plain"} onClick={show}>
        {sent && order ? "Envoyé à Théo ✓" : label}
      </Btn>
      {open ? (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40 p-4 sm:items-center" onClick={() => setOpen(false)}>
          <div className={`${cardCls} w-full max-w-lg space-y-3 text-left`} role="dialog" aria-modal="true" aria-label="Demander à Théo" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demander à Théo</h2>
            <input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="N° de commande, ex. #7965" className={fieldCls} aria-label="Numéro de commande" autoFocus={!order} />
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="La question" className={fieldCls} aria-label="Question" autoFocus={Boolean(order)} />
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
              <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
              Urgent (le client attend une réponse aujourd&apos;hui)
            </label>
            {error ? <Banner tone="red">{error}</Banner> : null}
            <div className="flex justify-end gap-2">
              <Btn onClick={() => setOpen(false)}>Fermer</Btn>
              <Btn variant="primary" busy={busy} disabled={!number.trim() || text.trim().length < 5} onClick={() => void send()}>
                Envoyer à Théo
              </Btn>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
