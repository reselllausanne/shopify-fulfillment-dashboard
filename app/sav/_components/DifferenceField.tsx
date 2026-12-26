"use client";

import { useId } from "react";
import { exchangeSplit, typedCustomerPays } from "@/shopify/returns/exchangeOffer";
import { fmtMoney } from "./ui";

/**
 * A dearer size or model (20 or more): what the customer pays on top. Used by both exchange screens (« Changer en
 * échange » and « Ouvrir un retour »). `value` null: untouched, the whole difference is asked, as the rule says.
 */
export function DifferenceField({ delta, currency = "CHF", value, onChange }: { delta: number; currency?: string; value: string | null; onChange: (v: string | null) => void }) {
  const id = useId();
  const pays = typedCustomerPays(value, delta);
  const split = exchangeSplit(delta, pays ?? null);
  const small = "h-8 rounded-md border border-slate-300 px-3 text-sm font-medium hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-800";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor={id}>Le client paie en plus</label>
        <input
          id={id}
          inputMode="decimal"
          value={value ?? delta.toFixed(2)}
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
          <button type="button" onClick={() => onChange(null)} className={small}>
            Tout facturer
          </button>
        )}
      </div>
      {pays === undefined ? (
        <p className="text-xs text-red-700 dark:text-red-300">Un montant entre 0 et {delta.toFixed(2)}.</p>
      ) : split.offered > 0 ? (
        <p className="text-xs text-slate-600 dark:text-slate-300">Offert par nous : {fmtMoney(split.offered, currency)}.</p>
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
