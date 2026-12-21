"use client";

import { useEffect, useState } from "react";
import type { ExchangeOptions } from "@/lib/sav/exchange";
import { Banner, Btn, fieldCls, fmtMoney, savApi } from "./ui";
import { EXCHANGE_OFFER_BELOW } from "@/shopify/returns/exchangeOffer";

/**
 * « Changer en échange » on a return file (lib/sav/exchange.ts): the SAV picks the new size, sees the difference,
 * and confirms. Nothing is bought here: the new size is bought once the pair is back and checked ok at the warehouse.
 */
export function ExchangeModal({ fileId, title, onClose, onDone }: { fileId: string; title: string; onClose: () => void; onDone: (message: string) => void }) {
  const [data, setData] = useState<(ExchangeOptions & { enabled: boolean }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [variantId, setVariantId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    savApi<ExchangeOptions & { enabled: boolean }>(`/api/sav/exchange?file=${encodeURIComponent(fileId)}`)
      .then((d) => {
        if (!live) return;
        setData(d);
        setVariantId(d.options[0]?.variantId ?? "");
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [fileId]);

  const chosen = data?.options.find((o) => o.variantId === variantId) ?? null;
  const currency = data?.current.currency ?? "CHF";
  const confirm = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const res = await savApi<{ message: string }>("/api/sav/exchange", { file: fileId, variantId: chosen.variantId });
      onDone(res.message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Changer en échange">
      <div className="w-full max-w-lg space-y-3 rounded-xl bg-white p-4 shadow-xl dark:bg-slate-900">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Changer en échange</h2>
        <p className="text-sm text-slate-700 dark:text-slate-300">{title}</p>
        {!data && !error ? <p className="text-sm text-slate-500">Lecture des tailles…</p> : null}
        {data ? (
          <>
            <p className="text-sm text-slate-700 dark:text-slate-300">
              Taille commandée : {data.current.size ?? "?"}
              {data.current.paid !== null ? `, payée ${fmtMoney(data.current.paid, currency)}` : ""}.
            </p>
            {data.options.length ? (
              <label className="block text-sm">
                <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Nouvelle taille</span>
                <select value={variantId} onChange={(e) => setVariantId(e.target.value)} className={fieldCls}>
                  {data.options.map((o) => (
                    <option key={o.variantId} value={o.variantId}>
                      {o.size}
                      {o.delta === null ? "" : o.delta >= EXCHANGE_OFFER_BELOW ? ` (+${fmtMoney(o.delta, currency)} à payer)` : o.delta > 0 ? ` (+${fmtMoney(o.delta, currency)} offert)` : o.delta < 0 ? ` (−${fmtMoney(-o.delta, currency)})` : " (même prix)"}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <Banner tone="amber">Aucune autre taille sur la fiche du produit.</Banner>
            )}
            {chosen ? (
              <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700 dark:text-slate-300">
                <li>Le client garde la même étiquette de retour (sinon une étiquette prépayée lui est envoyée). Pas de frais.</li>
                <li>Rien n&apos;est acheté maintenant : la nouvelle taille part à l&apos;achat dès que la paire revenue est contrôlée en bon état à l&apos;entrepôt.</li>
                {chosen.delta !== null && chosen.delta >= EXCHANGE_OFFER_BELOW ? <li>Taille plus chère : le client reçoit une facture de {fmtMoney(chosen.delta, currency)} après le contrôle, relancée toute seule ; l&apos;achat attend le paiement.</li> : null}
                {chosen.delta !== null && chosen.delta > 0 && chosen.delta < EXCHANGE_OFFER_BELOW ? <li>Différence de {fmtMoney(chosen.delta, currency)} offerte (moins de {EXCHANGE_OFFER_BELOW}) : rien à payer.</li> : null}
                <li>Le client reçoit un mail automatique avec la nouvelle taille et le prix : rien à lui écrire.</li>
                {chosen.delta !== null && chosen.delta < 0 ? <li>Taille moins chère : {fmtMoney(-chosen.delta, currency)} lui sont rendus après le contrôle (carte jusqu&apos;à 50 CHF, avoir au-delà).</li> : null}
                <li>Paire revenue abîmée ou portée : rien ne part tout seul, la décision revient à la SAV.</li>
              </ul>
            ) : null}
            {!data.enabled ? <Banner tone="amber">Actions désactivées sur le serveur : l&apos;échange ne peut pas être enregistré d&apos;ici.</Banner> : null}
          </>
        ) : null}
        {error ? <Banner tone="red">{error}</Banner> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Btn onClick={onClose} disabled={busy}>
            Fermer
          </Btn>
          <Btn variant="primary" busy={busy} disabled={!chosen || !data?.enabled || busy} onClick={() => void confirm()}>
            Enregistrer l&apos;échange
          </Btn>
        </div>
      </div>
    </div>
  );
}
