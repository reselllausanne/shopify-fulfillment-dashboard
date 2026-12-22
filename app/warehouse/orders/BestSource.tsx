"use client";

import { useCallback, useState, type ReactNode } from "react";
import type { BestSourceOffer, BestSourceResponse, BestSourceResult } from "@/app/api/orderbook/best-source/route";
import { fmtAge, fmtMoney } from "../_lib/format";
import { Btn, Chip, DefList, Drawer, EmptyState, Loading, Notice, cx } from "../_components/ui";

/**
 * « Meilleure source »: the suppliers we know with the pair in stock, cheapest first, what each saves against
 * StockX and the net margin the sale keeps. Asked one unit at a time, when a person opens it: the list itself
 * never reads the suppliers. Google (« Où acheter ailleurs ») stays the way out when no supplier has the pair.
 */

export type BestSourceState = BestSourceResponse | "loading";

export function useBestSources() {
  const [byUnit, setByUnit] = useState<Record<string, BestSourceState>>({});
  const load = useCallback(async (unitId: string) => {
    setByUnit((s) => ({ ...s, [unitId]: "loading" }));
    let next: BestSourceResponse;
    try {
      const res = await fetch(`/api/orderbook/best-source?${new URLSearchParams({ lineId: unitId })}`, { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as BestSourceResponse | null;
      next = json?.ok ? json : { ok: false, error: (json && !json.ok && json.error) || `Échec (${res.status}).` };
    } catch (err) {
      next = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    setByUnit((s) => ({ ...s, [unitId]: next }));
  }, []);
  return { byUnit, load };
}

const money = (v: number | null | undefined) => fmtMoney(v ?? null);
const offerName = (o: BestSourceOffer) => (o.laneLabel ? `${o.supplier} · ${o.laneLabel}` : o.supplier);

/** Against the StockX reference; a StockX lane is the reference itself, its gap says nothing. */
function savingsWords(o: BestSourceOffer): string | null {
  if (o.savingsChf == null || o.supplierKey === "stx") return null;
  if (Math.abs(o.savingsChf) < 0.5) return "prix StockX";
  return o.savingsChf > 0 ? `${money(o.savingsChf)} de moins que StockX` : `${money(-o.savingsChf)} de plus que StockX`;
}

function marginWords(o: BestSourceOffer): string {
  if (!o.margin) return "marge inconnue";
  return `marge ${money(o.margin.marginChf)}${o.margin.marginPct != null ? ` (${o.margin.marginPct} %)` : ""}`;
}

const BASIS_WORDS: Record<BestSourceOffer["cost"]["basis"], string> = {
  CHECKOUT: "total de la caisse StockX, frais et port compris",
  LANDED: "prix + port + TVA d'importation + douane",
  SHOP_NOTE: "prix de la boutique + son port",
  SHELF: "prix affiché, notre marge comprise : coût surestimé",
  PRICE: "prix fournisseur connu, sans port ajouté",
};

function SavingsChip({ o }: { o: BestSourceOffer }) {
  const words = savingsWords(o);
  if (!words) return null;
  return <Chip tone={o.savingsChf! >= 0.5 ? "green" : o.savingsChf! <= -0.5 ? "red" : "slate"}>{words}</Chip>;
}

function OfferChips({ o, express }: { o: BestSourceOffer; express: boolean }) {
  return (
    <>
      <Chip tone="slate">stock {o.stock}</Chip>
      {o.stale ? (
        <Chip tone="amber" title={`Prix lu ${fmtAge(o.seenAt)}`}>
          prix ancien
        </Chip>
      ) : (
        <span className="text-xs text-slate-400">vu {fmtAge(o.seenAt)}</span>
      )}
      {o.sizeMatches === false ? (
        <Chip tone="red" title="Même code-barres, autre taille annoncée par le fournisseur">
          taille {o.sizeSeen ?? "?"} à vérifier
        </Chip>
      ) : null}
      {express && o.fitsExpress === false ? <Chip tone="amber">trop lent pour l'express</Chip> : null}
      {o.otherBarcode ? (
        <Chip tone="amber" title="Même modèle et même taille selon KickDB, sous un autre code-barres : vérifier la paire avant d'acheter">
          autre code-barres
        </Chip>
      ) : null}
    </>
  );
}

function OfferLink({ o, className }: { o: BestSourceOffer; className?: string }) {
  if (!o.url) return null;
  return (
    <a className={cx("text-sm underline", className)} href={o.url} target="_blank" rel="noopener noreferrer">
      Voir l'offre →
    </a>
  );
}

/** One line in the row of the list, once the unit was opened. */
export function BestSourceWord({ state }: { state: BestSourceState | undefined }) {
  if (!state) return null;
  if (state === "loading") return <div className="text-xs text-slate-500 dark:text-slate-400">Meilleure source : lecture des fournisseurs…</div>;
  if (!state.ok) return <div className="text-xs text-amber-700 dark:text-amber-300">Meilleure source : {state.error}</div>;
  const b = state.best;
  if (!b) return <div className="text-xs text-slate-600 dark:text-slate-300">Meilleure source : aucun fournisseur en stock, voir « Où acheter ailleurs ».</div>;
  return (
    <div className="text-xs text-slate-600 dark:text-slate-300">
      <span className="font-semibold">
        Meilleure source : {offerName(b)} {money(b.costChf)}
      </span>
      {[savingsWords(b), b.margin ? marginWords(b) : null]
        .filter(Boolean)
        .map((t) => (
          <span key={t}> · {t}</span>
        ))}
    </div>
  );
}

function marginRows(o: BestSourceOffer, result: BestSourceResult): [ReactNode, ReactNode][] {
  const m = o.margin!;
  return [
    [`Vente (${result.sale?.basis ?? ""})`, `${money(m.saleChf)}${result.sale?.source ? ` · ${result.sale.source}` : ""}`],
    ["Frais du canal", `− ${money(m.commissionChf + m.paymentFeesChf)}`],
    ["TVA due", `− ${money(m.vatChf)}`],
    ["Achat", `− ${money(m.purchaseChf)}`],
    ["Port", `− ${money(m.shippingChf)}`],
    ["Douane, TVA d'import.", `− ${money(m.customsChf)}`],
    [<span key="k" className="font-semibold">Marge nette</span>, <span key="v" className={cx("font-semibold", m.marginChf >= 0 ? "text-[#0A7A2C] dark:text-emerald-300" : "text-red-700 dark:text-red-300")}>{money(m.marginChf)}{m.marginPct != null ? ` (${m.marginPct} %)` : ""}</span>],
  ];
}

function BestBox({ o, result, onBought }: { o: BestSourceOffer; result: BestSourceResult; onBought: (supplier: string) => void }) {
  const m = o.margin;
  const express = Boolean(result.line?.express);
  return (
    <section className="rounded-lg border border-[#BDEFCB] bg-[#E6F9EB]/60 p-3 dark:border-emerald-800 dark:bg-emerald-950/30">
      <div className="text-xs font-semibold uppercase tracking-wide text-[#0A7A2C] dark:text-emerald-300">Meilleure source</div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-base font-semibold text-slate-900 dark:text-slate-100">{offerName(o)}</span>
        <span className="text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">{money(o.costChf)}</span>
      </div>
      <div className="text-xs text-slate-500 dark:text-slate-400">Coût rendu chez nous : {BASIS_WORDS[o.cost.basis]}.</div>
      {o.productName ? (
        <div className="truncate text-xs text-slate-500 dark:text-slate-400" title={o.productName}>
          {o.productName}
          {o.sizeSeen ? ` · ${o.sizeSeen}` : ""}
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <SavingsChip o={o} />
        <OfferChips o={o} express={express} />
      </div>
      <div className={cx("mt-2 text-sm font-semibold", !m ? "text-slate-500 dark:text-slate-400" : m.marginChf >= 0 ? "text-[#0A7A2C] dark:text-emerald-300" : "text-red-700 dark:text-red-300")}>
        {m ? `Marge nette : ${money(m.marginChf)}${m.marginPct != null ? ` (${m.marginPct} %)` : ""}` : "Marge nette : prix de vente inconnu"}
      </div>
      {m ? (
        <div className="mt-2">
          <DefList rows={marginRows(o, result)} />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <OfferLink o={o} />
        <Btn size="sm" onClick={() => onBought(o.supplier)}>
          Acheté ici
        </Btn>
      </div>
    </section>
  );
}

function StockxLine({ result }: { result: BestSourceResult }) {
  const s = result.stockx;
  if (!s) return <p className="text-xs text-slate-500 dark:text-slate-400">Pas de prix StockX connu pour cette paire : l'économie ne peut pas être calculée.</p>;
  const lane = s.lane === "standard" ? "standard" : s.lane === "express" ? "express" : s.lane === "expedited" ? "express vendeur" : null;
  return (
    <p className="text-xs text-slate-600 dark:text-slate-300">
      Référence StockX : <span className="font-semibold tabular-nums">{money(s.chf)}</span>
      {lane ? ` (${lane})` : ""}, {s.source === "LIVE" ? "total vu à la caisse par l'acheteur automatique" : "prix du catalogue"} {s.checkedAt ? fmtAge(s.checkedAt) : ""}.
    </p>
  );
}

export function BestSourceDrawer({
  title,
  subtitle,
  state,
  onClose,
  onRetry,
  onGoogle,
  onBought,
}: {
  title: string;
  subtitle?: string | null;
  state: BestSourceState | undefined;
  onClose: () => void;
  onRetry: () => void;
  onGoogle: () => void;
  onBought: (supplier: string) => void;
}) {
  const result = state && state !== "loading" && state.ok ? state : null;
  const best = result?.best ?? null;
  const express = Boolean(result?.line?.express);
  return (
    <Drawer
      open
      title="Meilleure source"
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>Fermer</Btn>
          <Btn onClick={onGoogle} title="Les boutiques que Google connaît pour cet article, chaque fiche lue">
            Où acheter ailleurs
          </Btn>
          <Btn variant="primary" onClick={() => onBought(best?.supplier ?? "")}>
            Saisir l'achat
          </Btn>
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">
        {title}
        {subtitle ? ` · ${subtitle}` : ""}. Nos fournisseurs qui ont cette paire en stock, du moins cher au plus cher, avec la marge qui reste sur la vente. Rien n'est acheté ici.
      </p>
      {!state || state === "loading" ? (
        <Loading label="Lecture des fournisseurs…" />
      ) : !state.ok ? (
        <>
          <Notice tone="amber">{state.error}</Notice>
          <div className="mt-3 flex flex-wrap gap-2">
            <Btn size="sm" onClick={onRetry}>
              Réessayer
            </Btn>
            <Btn size="sm" variant="primary" onClick={onGoogle}>
              Où acheter ailleurs (Google)
            </Btn>
          </div>
        </>
      ) : (
        <div className="space-y-4">
          {best ? (
            <BestBox o={best} result={state} onBought={onBought} />
          ) : (
            <EmptyState title="Aucun fournisseur connu n'a cette paire en stock.">
              <span className="block">Chercher les boutiques qui la vendent sur Google.</span>
              <Btn variant="primary" className="mt-3" onClick={onGoogle}>
                Où acheter ailleurs (Google)
              </Btn>
            </EmptyState>
          )}
          <StockxLine result={state} />
          {state.offers.length > 1 || (state.offers.length === 1 && state.offers[0].key !== best?.key) ? (
            <section>
              <h3 className="mb-1 text-sm font-semibold text-slate-900 dark:text-slate-100">Toutes les offres en stock ({state.offers.length})</h3>
              <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                {state.offers.map((o) => (
                  <li key={o.key} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span className="min-w-[9rem] font-semibold text-slate-900 dark:text-slate-100">
                      {offerName(o)}
                      {o.key === best?.key ? (
                        <Chip tone="green" className="ml-1.5">
                          meilleure
                        </Chip>
                      ) : null}
                    </span>
                    <span className="tabular-nums">{money(o.costChf)}</span>
                    <SavingsChip o={o} />
                    <span className={cx("text-xs", o.margin && o.margin.marginChf < 0 ? "text-red-700 dark:text-red-300" : "text-slate-500 dark:text-slate-400")}>{marginWords(o)}</span>
                    <OfferChips o={o} express={express} />
                    <OfferLink o={o} className="text-xs" />
                    <Btn size="sm" className="ml-auto" onClick={() => onBought(o.supplier)}>
                      Acheté ici
                    </Btn>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {state.notes.length ? (
            <ul className="space-y-1 text-xs text-slate-600 dark:text-slate-300">
              {state.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
          <details className="text-xs text-slate-500 dark:text-slate-400">
            <summary className="cursor-pointer select-none">Comment c'est calculé</summary>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {state.assumptions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </Drawer>
  );
}
