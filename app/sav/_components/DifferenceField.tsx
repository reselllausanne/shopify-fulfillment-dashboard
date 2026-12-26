"use client";

import { useId } from "react";
import { costWords, exchangeSplit, sayToCustomer, typedCustomerPays, type PurchaseCost } from "@/shopify/returns/exchangeOffer";
import { fmtMoney } from "./ui";

/**
 * A dearer size or model (20 or more): what the customer pays on top. Used by both exchange screens (« Changer en
 * échange » and « Ouvrir un retour »). `value` null: untouched, the amount proposed from our real cost, or the whole
 * difference when that cost is not known.
 */
export function DifferenceField({ delta, currency = "CHF", unsure = false, cost, suggested, value, onChange }: { delta: number; currency?: string; /** GOAT did not answer. */ unsure?: boolean; cost: PurchaseCost | null; suggested: number | null; value: string | null; onChange: (v: string | null) => void }) {
  const id = useId();
  const pays = typedCustomerPays(value, delta, suggested);
  const split = exchangeSplit(delta, pays ?? null);
  const small = "h-8 rounded-md border border-slate-300 px-3 text-sm font-medium hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-800";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor={id}>Le client paie en plus</label>
        <input
          id={id}
          inputMode="decimal"
          value={value ?? (suggested ?? delta).toFixed(2)}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={pays === undefined}
          className="h-8 w-24 rounded-md border border-slate-300 bg-transparent px-2 text-right tabular-nums dark:border-slate-600"
        />
        <span>{currency}</span>
        {split.due > 0 || pays === undefined ? (
          <button type="button" onClick={() => onChange("0")} className={small}>
            Offrir la différence
          </button>
        ) : (
          <button type="button" onClick={() => onChange(delta.toFixed(2))} className={small}>
            Facturer {delta.toFixed(2)}
          </button>
        )}
      </div>
      {pays === undefined ? (
        <p className="text-xs text-red-700 dark:text-red-300">Un montant entre 0 et {delta.toFixed(2)}.</p>
      ) : unsure && split.due > 0 ? (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          GOAT n&apos;a pas répondu : cette taille y est peut-être moins chère. Ne donne pas encore ce prix au client, choisis une autre taille puis celle-ci dans une minute.
        </p>
      ) : cost ? (
        <>
          <p className="text-sm font-medium">{sayToCustomer(split.due, currency)}.</p>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            {costWords(cost)}.{" "}
            {cost.url ? (
              <a href={cost.url} target="_blank" rel="noreferrer" className="underline">
                Voir sur GOAT
              </a>
            ) : null}
          </p>
        </>
      ) : split.offered > 0 ? (
        <p className="text-xs text-slate-600 dark:text-slate-300">Offert par nous : {fmtMoney(split.offered, currency)}. Prix d&apos;achat inconnu.</p>
      ) : null}
    </div>
  );
}

/** The size costs less elsewhere (GOAT…): a person buys it, the StockX buyer leaves it alone. */
export function ByHandBox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4" />
      <span>Moins cher ailleurs (GOAT…) : achat à la main. L&apos;acheteur automatique n&apos;y touche pas.</span>
    </label>
  );
}
