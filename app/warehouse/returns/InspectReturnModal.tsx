"use client";

import { useState } from "react";
import { CONDITION, type Condition } from "@/app/ops/retours/live";
import type { ReturnPair } from "@/shopify/returns/returnPairs";
import { Btn, Modal, Thumb, Toggle, cx, inputCls } from "../_components/ui";
import { ReturnIntakePairs } from "./ReturnIntake";

export type InspectTarget = { id: string; orderName: string; product: string; imageUrl?: string | null; platform?: string | null };

/** Who takes it from here, per channel: the SAV sheet for the shop, nobody for a Decathlon pair in good state (refunded by itself), the marketplace portal otherwise. */
export function nextStepWords(platform: string | null | undefined, restocked: boolean): string {
  const p = String(platform ?? "shopify").toLowerCase();
  const where = p === "shopify" ? "Le SAV décide du remboursement depuis la fiche commande." : p === "decathlon" ? (restocked ? "Client remboursé automatiquement par Decathlon dans les minutes qui suivent." : "Le SAV a sa tâche : remboursement sur le portail Decathlon.") : p.startsWith("galaxus") ? "Le SAV a sa tâche : à régler avec Galaxus." : "Le SAV a sa tâche.";
  return restocked ? where : `Mettre la paire de côté. ${where}`;
}

/**
 * The parcel is on the bench: the warehouse says in which state the pair came back, nothing else. No customer, no
 * amounts, no refund: customer service does those from its own file (its task opens by itself from this gesture,
 * whatever the channel). Same server action as that file.
 */
export function InspectReturnModal({ target, onClose, onDone, scannedGtin }: { target: InspectTarget; onClose: () => void; onDone: (message: string) => void; scannedGtin?: string | null }) {
  const [condition, setCondition] = useState<Condition | null>(null);
  const [boxOk, setBoxOk] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // « ok »: the pairs now enter the warehouse here (label printed at this desk, rack place reserved).
  const [intake, setIntake] = useState<{ orderName: string; pairs: ReturnPair[] } | null>(null);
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
      if (!data?.restocked) {
        onDone(`${target.orderName} contrôlé. ${nextStepWords(target.platform, false)}`);
        return;
      }
      setIntake({ orderName: String(data.orderName ?? target.orderName), pairs: Array.isArray(data.pairs) ? data.pairs : [] });
      setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  if (intake) {
    return (
      <Modal
        open
        title={`Retour ${target.orderName} : en stock`}
        onClose={() => onDone(`${target.orderName} contrôlé : paire rentrée en stock entrepôt. ${nextStepWords(target.platform, true)}`)}
        footer={
          <div className="flex justify-end">
            <Btn variant="primary" onClick={() => onDone(`${target.orderName} contrôlé : paire rentrée en stock entrepôt. ${nextStepWords(target.platform, true)}`)}>
              Terminé
            </Btn>
          </div>
        }
      >
        <ReturnIntakePairs returnId={target.id} orderName={intake.orderName} pairs={intake.pairs} imageUrl={target.imageUrl} scannedGtin={scannedGtin ?? null} fallbackName={target.product} />
      </Modal>
    );
  }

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
