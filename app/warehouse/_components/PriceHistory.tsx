"use client";

import type { PriceObservationsAnswer } from "@/app/api/price-observations/route";
import { SOURCE_KIND_LABELS, normalizeGtin, type PriceObservationView, type SourceKind } from "@/lib/priceObservations/normalize";
import { fmtAge, fmtDateTime, fmtMoney, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Chip, ErrorNote, Loading } from "./ui";

const KIND_TONE: Record<SourceKind, Tone> = { google_shopping: "slate", shop_page: "blue", store_manual: "green", supplier_csv: "amber", goat: "slate" };

async function loadHistory(gtin: string): Promise<PriceObservationView[]> {
  const res = await fetch(`/api/price-observations?view=latest&gtin=${encodeURIComponent(gtin)}`, { cache: "no-store" });
  const json = (await res.json().catch(() => null)) as PriceObservationsAnswer | null;
  if (!json?.ok) throw new Error(json && !json.ok ? json.error : `Historique indisponible (${res.status}).`);
  return json.observations;
}

/**
 * "Historique des prix" of one barcode: the latest price each source showed (Google Shopping, shop pages read by
 * "Où acheter", prices noted in a store, supplier lines), cheapest first. Change `reloadKey` to read it again.
 * `quiet`: shown as an extra on another screen, the panel disappears instead of showing an error.
 */
export function PriceHistory({
  gtin,
  reloadKey,
  title = "Historique des prix",
  className,
  quiet,
}: {
  gtin: string | null | undefined;
  reloadKey?: unknown;
  title?: string;
  className?: string;
  quiet?: boolean;
}) {
  const code = gtin ? normalizeGtin(gtin) : null;
  const history = useLoad<PriceObservationView[]>(() => loadHistory(code as string), [code, reloadKey], { enabled: Boolean(code) });
  if (!code || (quiet && history.error)) return null;
  const rows = history.data ?? [];

  return (
    <section className={className}>
      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
      <p className="mb-1 text-xs text-slate-500 dark:text-slate-400">Dernier prix vu par source pour {code}, le moins cher en premier.</p>
      {history.error ? (
        <ErrorNote error={history.error} onRetry={() => void history.reload()} />
      ) : history.loading && !history.data ? (
        <Loading label="Lecture des prix relevés…" />
      ) : rows.length === 0 ? (
        <p className="py-2 text-sm text-slate-500 dark:text-slate-400">Aucun prix relevé pour ce code-barres.</p>
      ) : (
        <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
          {rows.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
              <span className="min-w-[6.5rem] font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {o.price != null ? fmtMoney(o.price, o.currency ?? "") : "—"}
                {o.currency ? "" : <span className="ml-1 text-xs font-normal text-amber-700">devise ?</span>}
              </span>
              <span className="min-w-0 font-medium text-slate-800 dark:text-slate-200">
                {o.sourceName}
                {o.isSelf ? (
                  <Chip tone="slate" className="ml-1.5">
                    nous
                  </Chip>
                ) : null}
              </span>
              <Chip tone={KIND_TONE[o.sourceKind]}>{SOURCE_KIND_LABELS[o.sourceKind]}</Chip>
              {o.inStock === true ? <Chip tone="green">en stock</Chip> : o.inStock === false ? <Chip tone="red">épuisé</Chip> : null}
              <span className="text-xs text-slate-500 dark:text-slate-400" title={fmtDateTime(o.observedAt)}>
                {o.size ? `${o.size} · ` : o.sourceKind === "google_shopping" ? "taille non vérifiée · " : ""}
                {fmtAge(o.observedAt)}
              </span>
              {o.url ? (
                <a className="ml-auto text-xs underline" href={o.url} target="_blank" rel="noopener noreferrer">
                  Voir →
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
