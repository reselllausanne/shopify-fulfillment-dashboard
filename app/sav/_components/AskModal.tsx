"use client";

import { useState } from "react";
import type { SavRequestRow } from "@/lib/sav/requests";
import { Banner, Btn, cardCls, fieldCls, fmtMoney, savApi } from "./ui";

export type AskState = { action: string | null; lineId: string | null; text: string; amount: number | null; urgent: boolean };

/** « Demander à Théo » on an order (Shopify name or Galaxus number): the question stays visible until answered. */
export function AskModal({ order, currency, draft, onClose, onSent }: { order: string; currency: string; draft: AskState; onClose: () => void; onSent: (item: SavRequestRow, pushed: boolean) => void }) {
  const { amount } = draft;
  const [text, setText] = useState(draft.text);
  const [urgent, setUrgent] = useState(draft.urgent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ item: SavRequestRow; pushed: boolean }>("/api/sav/requests", { order, lineId: draft.lineId, action: draft.action, text, amount, urgent });
      onSent(r.item, r.pushed);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" onClick={onClose}>
      <div className={`${cardCls} w-full max-w-lg space-y-3`} role="dialog" aria-modal="true" aria-label="Demander à Théo" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demander à Théo, commande {order}</h2>
        <p className="text-sm text-slate-600 dark:text-slate-300">
          La question reste visible jusqu&apos;à sa réponse ; la réponse s&apos;affiche sur cette fiche.
          {amount !== null ? ` L'accord vaudra pour ${fmtMoney(amount, currency)} au plus.` : ""}
        </p>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className={fieldCls} autoFocus aria-label="Question" />
        <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
          <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
          Urgent (le client attend une réponse aujourd&apos;hui)
        </label>
        {error ? <Banner tone="red">{error}</Banner> : null}
        <div className="flex justify-end gap-2">
          <Btn onClick={onClose}>Fermer</Btn>
          <Btn variant="primary" busy={busy} disabled={text.trim().length < 5} onClick={() => void send()}>
            Envoyer à Théo
          </Btn>
        </div>
      </div>
    </div>
  );
}
