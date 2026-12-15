"use client";

import { useState } from "react";
import { CONDITION, type Condition } from "@/app/ops/retours/live";
import { Btn, Modal, Thumb, Toggle, cx, inputCls } from "../_components/ui";

export type InspectTarget = { id: string; orderName: string; product: string; imageUrl?: string | null };

/**
 * The parcel is on the bench: the warehouse says in which state the pair came back, nothing else. No customer, no
 * amounts, no refund: customer service does those from its own file. Same server action as that file.
 */
export function InspectReturnModal({ target, onClose, onDone }: { target: InspectTarget; onClose: () => void; onDone: (message: string) => void }) {
  const [condition, setCondition] = useState<Condition | null>(null);
  const [boxOk, setBoxOk] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsNote = condition !== null && condition !== "ok";

  const submit = async () => {
    if (!condition || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/ops/returns/${target.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "inspect", condition, boxOk, note }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false) throw new Error(String(data?.message ?? `Erreur ${res.status}`));
      onDone(
        !data?.restocked
          ? `${target.orderName} contrôlé. Mettre la paire de côté : le service client décide.`
          : data.restockOk === false
            ? `${target.orderName} contrôlé, mais la remise en stock est incomplète : prévenir Théo.`
            : `${target.orderName} contrôlé : paire remise en stock.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={`Retour ${target.orderName}`}
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!condition || (needsNote && !note.trim())} onClick={() => void submit()}>
            Valider
          </Btn>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Thumb src={target.imageUrl} size={96} alt={target.product} />
          <div className="text-base font-semibold text-slate-900 dark:text-slate-100">{target.product}</div>
        </div>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="État de la paire">
          {(Object.keys(CONDITION) as Condition[]).map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={condition === c}
              onClick={() => setCondition(c)}
              className={cx(
                "rounded-lg border-2 p-3 text-left",
                condition === c ? "border-[#02C73A] bg-green-50 dark:bg-green-950" : "border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
              )}
            >
              <span className="block text-sm font-semibold text-slate-900 dark:text-slate-100">{CONDITION[c].label}</span>
              <span className="mt-0.5 block text-xs text-slate-500">{CONDITION[c].description.replace("le SAV", "le service client")}</span>
            </button>
          ))}
        </div>
        <Toggle checked={boxOk} onChange={setBoxOk} label="Boîte d'origine en bon état" />
        {needsNote ? (
          <textarea className={cx(inputCls, "min-h-[80px] w-full py-2")} placeholder="Qu'est-ce qui ne va pas ?" aria-label="Qu'est-ce qui ne va pas ?" value={note} onChange={(e) => setNote(e.target.value)} />
        ) : null}
        {error ? <p className="text-sm font-medium text-red-600">{error}</p> : null}
      </div>
    </Modal>
  );
}
