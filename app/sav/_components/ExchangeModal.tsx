"use client";

import { useEffect, useState } from "react";
import type { ExchangeOption, ExchangeOptions } from "@/lib/sav/exchange";
import { Banner, Btn, fieldCls, fmtMoney, savApi } from "./ui";
import { ByHandBox, DifferenceField } from "./DifferenceField";
import { EXCHANGE_OFFER_BELOW, exchangeSplit, suggestedCustomerPays, typedCustomerPays } from "@/shopify/returns/exchangeOffer";

/**
 * « Changer en échange » on a return file (lib/sav/exchange.ts): the SAV picks the new size, sees the difference,
 * and confirms. Nothing is bought here: the new size is bought once the pair is back and checked ok at the warehouse.
 */
export function ExchangeModal({ fileId, title, onClose, onDone }: { fileId: string; title: string; onClose: () => void; onDone: (message: string) => void }) {
  const [data, setData] = useState<(ExchangeOptions & { enabled: boolean }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [variantId, setVariantId] = useState("");
  /** What the customer pays on top, as typed. Null: the rule. */
  const [pays, setPays] = useState<string | null>(null);
  /** Null: untouched, by hand when GOAT is where it is best bought. */
  const [byHand, setByHand] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    // GOAT is slow at times: asked again twice before saying the price is not sure.
    const read = async () => {
      for (let tries = 0; ; tries++) {
        const d = await savApi<ExchangeOptions & { enabled: boolean }>(`/api/sav/exchange?file=${encodeURIComponent(fileId)}`);
        if (!d.goatDown || tries >= 2 || !live) return d;
        await new Promise((r) => setTimeout(r, 1500));
      }
    };
    read()
      .then((d) => {
        if (!live) return;
        setData(d);
        setVariantId(d.options.find((o) => o.available)?.variantId ?? "");
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [fileId]);

  const chosen = data?.options.find((o) => o.variantId === variantId) ?? null;
  const currency = data?.current.currency ?? "CHF";
  const dearer = chosen !== null && chosen.delta !== null && chosen.delta >= EXCHANGE_OFFER_BELOW;
  const suggest = (o: ExchangeOption) => suggestedCustomerPays(data?.current.paid ?? null, o.delta, o.cost);
  const customerPays = dearer ? typedCustomerPays(pays, chosen.delta!, suggest(chosen)) : null;
  const split = exchangeSplit(chosen?.delta, customerPays ?? null);
  const hand = dearer && (byHand ?? chosen.cost?.source === "GOAT");
  /** What the size changes for the customer, as proposed. */
  const words = (o: ExchangeOption): string => {
    if (!o.available) return " (épuisée)";
    if (o.delta === null) return "";
    const s = exchangeSplit(o.delta, suggest(o));
    if (s.due > 0 && data?.goatDown) return " (prix à vérifier)";
    return s.due > 0 ? ` (+${fmtMoney(s.due, currency)} à payer)` : s.credit > 0 ? ` (−${fmtMoney(s.credit, currency)})` : " (même prix pour le client)";
  };
  const confirm = async () => {
    if (!chosen || customerPays === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const res = await savApi<{ message: string }>("/api/sav/exchange", { file: fileId, variantId: chosen.variantId, customerPays, buyByHand: hand });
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
        {!data && !error ? <p className="text-sm text-slate-500">Lecture des tailles et des prix…</p> : null}
        {data ? (
          <>
            <p className="text-sm text-slate-700 dark:text-slate-300">
              Taille commandée : {data.current.size ?? "?"}
              {data.current.paid !== null ? `, payée ${fmtMoney(data.current.paid, currency)}` : ""}.
            </p>
            {data.options.length ? (
              <label className="block text-sm">
                <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Nouvelle taille</span>
                <select
                  value={variantId}
                  onChange={(e) => {
                    setVariantId(e.target.value);
                    setPays(null);
                    setByHand(null);
                  }}
                  className={fieldCls}
                >
                  {data.options.map((o) => (
                    <option key={o.variantId} value={o.variantId} disabled={!o.available}>
                      {o.size}
                      {words(o)}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <Banner tone="amber">Aucune autre taille sur la fiche du produit.</Banner>
            )}
            {dearer ? (
              <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <DifferenceField delta={chosen.delta!} unsure={data.goatDown} currency={currency} cost={chosen.cost} suggested={suggest(chosen)} value={pays} onChange={setPays} />
                <ByHandBox checked={hand} onChange={setByHand} />
              </div>
            ) : null}
            {chosen ? (
              <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700 dark:text-slate-300">
                <li>Le client garde la même étiquette de retour (sinon une étiquette prépayée lui est envoyée). Pas de frais.</li>
                <li>Rien n&apos;est acheté maintenant : la nouvelle taille {hand ? "est à acheter à la main" : "part à l'achat"} dès que la paire revenue est contrôlée en bon état à l&apos;entrepôt.</li>
                {split.due > 0 ? <li>Le client reçoit une facture de {fmtMoney(split.due, currency)} après le contrôle, relancée toute seule ; l&apos;achat attend le paiement.</li> : null}
                {split.offered > 0 && split.due === 0 ? <li>Même prix pour le client : rien à payer.</li> : null}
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
          <Btn variant="primary" busy={busy} disabled={!chosen || customerPays === undefined || !data?.enabled || busy} onClick={() => void confirm()}>
            Enregistrer l&apos;échange
          </Btn>
        </div>
      </div>
    </div>
  );
}
