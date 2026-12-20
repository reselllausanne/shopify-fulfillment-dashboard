"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { OwnPriceRow, OwnSalesAnswer } from "@/lib/warehouse/ownPrices";
import { WarehouseProvider, useWarehouse } from "@/app/warehouse/_lib/context";
import { errorMessage, newOpKey, whGet, whPost } from "@/app/warehouse/_lib/api";
import { fmtDateTime, itemTitle } from "@/app/warehouse/_lib/format";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, Segmented, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "@/app/warehouse/_components/ui";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Prix du stock (Admin): the same repricing as a depositor's « Mes prix », for our own pairs (StockX stock and
 * customer returns). Per model and size: a fixed price, or « Auto » (stay X CHF or X % under the lowest price asked
 * elsewhere, never more than 30 % under it), or back to the catalogue price. Several models can be ticked and given
 * one rule. Prices and rules are the depositor ones (lib/warehouse/pricing.ts, scope OWN_PRICING_SCOPE).
 */

const PAGE = 50;
type Only = "ALL" | "PRICED" | "UNPRICED" | "RETURNED";
type Mode = "FIXED" | "UNDERCUT_CHF" | "UNDERCUT_PCT" | "CLEAR";
type ApplyResult = { updated: number; units: number; lines: { itemId: string; newPublicPrice: string | null; market: number | null; skipped: string | null }[] };

const chf = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(2)} CHF`);
const num = (v: string) => Number(v.replace(",", "."));
const sourceLabel = (key: string | null) => (!key ? "" : /^stx/i.test(key) ? "StockX" : "autre vendeur");

/** What an Auto rule gives today (same arithmetic as the server: 5 centimes, never more than 30 % under the lowest). */
function autoPrice(lowest: number, gap: number, unit: "CHF" | "PCT"): number {
  const raw = unit === "CHF" ? lowest - gap : lowest * (1 - gap / 100);
  return Math.max(Math.round(lowest * 0.7 * 20) / 20, Math.round(raw * 20) / 20);
}

function PriceControl({ row, disabled, bulk, onApply }: { row?: OwnPriceRow; disabled: boolean; bulk?: boolean; onApply: (mode: Mode, value: string) => void }) {
  const initial = {
    auto: row?.rule != null,
    unit: (row?.rule?.mode === "UNDERCUT_PCT" ? "PCT" : "CHF") as "CHF" | "PCT",
    value: row?.rule ? String(row.rule.amount) : row?.ourPrice != null ? row.ourPrice.toFixed(2) : "",
  };
  const [auto, setAuto] = useState(initial.auto);
  const [unit, setUnit] = useState(initial.unit);
  const [value, setValue] = useState(initial.value);
  const key = `${initial.auto}|${initial.unit}|${initial.value}`;
  useEffect(() => {
    setAuto(initial.auto);
    setUnit(initial.unit);
    setValue(initial.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const valid = num(value) > 0;
  const changed = auto !== initial.auto || unit !== initial.unit || value !== initial.value;
  const mode: Mode = auto ? (unit === "PCT" ? "UNDERCUT_PCT" : "UNDERCUT_CHF") : "FIXED";
  const save = () => {
    if (valid && (changed || bulk) && !disabled) onApply(mode, value.trim().replace(",", "."));
  };
  const estimate = auto && row?.marketLowest != null && valid ? autoPrice(row.marketLowest, num(value), unit) : null;
  return (
    <div
      className="flex flex-col items-end gap-1"
      onBlur={(e) => {
        if (!bulk && !e.currentTarget.contains(e.relatedTarget as Node | null)) save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
      }}
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Segmented<"FIXED" | "AUTO"> value={auto ? "AUTO" : "FIXED"} onChange={(v) => setAuto(v === "AUTO")} options={[{ value: "FIXED", label: "Prix fixe" }, { value: "AUTO", label: "Auto" }]} />
        <input
          className={inputCls + " w-24 text-right tabular-nums"}
          inputMode="decimal"
          placeholder={auto ? "− 1" : row?.catalogPrice != null ? row.catalogPrice.toFixed(2) : "Prix"}
          value={value}
          disabled={disabled}
          onChange={(e) => setValue(e.target.value)}
          aria-label={auto ? "Écart sous le prix le plus bas" : "Prix de vente"}
        />
        {auto ? (
          <Segmented<"CHF" | "PCT"> value={unit} onChange={setUnit} options={[{ value: "CHF", label: "CHF" }, { value: "PCT", label: "%" }]} />
        ) : (
          <span className="text-xs text-slate-500">CHF</span>
        )}
        <Btn variant="primary" disabled={disabled || !valid || (!bulk && !changed)} onClick={save}>
          {bulk ? "Appliquer" : "Enregistrer"}
        </Btn>
      </div>
      {auto ? (
        <p className="text-xs text-slate-500">
          Toujours {value || "X"} {unit === "PCT" ? "%" : "CHF"} sous le prix le plus bas, jamais plus de 30 % dessous.
          {estimate != null ? <span className="font-semibold text-[#0A7A2C]"> Prix de vente aujourd&apos;hui : {chf(estimate)}</span> : !bulk && row?.marketLowest == null ? " Aucun prix d'un autre vendeur : choisissez un prix fixe." : ""}
        </p>
      ) : null}
    </div>
  );
}

function Row({ row, readOnly, selected, saving, onToggle, onApply }: { row: OwnPriceRow; readOnly: boolean; selected: boolean; saving: boolean; onToggle: () => void; onApply: (mode: Mode, value: string) => void }) {
  const effective = row.ourPrice ?? row.catalogPrice;
  const undercut = row.partnerPrice !== null && effective !== null && row.partnerPrice < effective;
  const aboveMarket = row.marketLowest != null && effective != null && effective > row.marketLowest;
  return (
    <tr className={rowCls}>
      <Td>
        <input type="checkbox" checked={selected} onChange={onToggle} aria-label="Cocher ce modèle" />
      </Td>
      <Td>
        <div className="flex items-center gap-3">
          <Thumb src={row.itemImageUrl} size={40} />
          <div className="min-w-0">
            <div className="truncate font-medium text-slate-900 dark:text-slate-100">{itemTitle(row.itemBrand, row.itemName)}</div>
            <div className="font-mono text-xs text-slate-500">
              {row.itemStyleCode ?? ""}
              {row.lastReceivedAt ? ` · reçu ${fmtDateTime(row.lastReceivedAt)}` : ""}
            </div>
          </div>
        </div>
      </Td>
      <Td>{row.itemSizeLabel ?? "—"}</Td>
      <Td className="text-right tabular-nums">
        {row.present}
        {row.sellable < row.present ? <div className="text-xs text-amber-700">{row.present - row.sellable} pas en vente</div> : null}
        {row.sold > 0 ? <div className="text-xs text-slate-500">{row.sold} vendue{row.sold > 1 ? "s" : ""}</div> : null}
        {row.returnedToPrice > 0 ? (
          <div className="mt-1">
            <Chip tone="amber">{row.returnedToPrice > 1 ? `${row.returnedToPrice} retours` : "Retour"} : prix à revoir</Chip>
          </div>
        ) : null}
      </Td>
      <Td className="text-right tabular-nums">
        {row.marketLowest == null ? <span className="text-slate-400">—</span> : chf(row.marketLowest)}
        {row.marketLowest != null ? <div className="text-xs text-slate-500">{sourceLabel(row.marketSource)}{row.marketOffers > 1 ? ` · ${row.marketOffers} offres` : ""}</div> : null}
      </Td>
      <Td className="text-right tabular-nums">
        {row.catalogPrice === null ? <Chip tone="amber">Aucun prix connu</Chip> : chf(row.catalogPrice)}
        {row.partnerPrice !== null ? (
          <div className="text-xs text-slate-500">
            déposant {chf(row.partnerPrice)}
            {undercut ? <span className="text-amber-700"> · passe avant nous</span> : null}
          </div>
        ) : null}
      </Td>
      <Td className="text-right tabular-nums">
        {row.ourPrice === null ? <span className="text-slate-400">catalogue</span> : <span className="font-semibold">{chf(row.ourPrice)}</span>}
        {row.rule ? <div className="text-xs text-[#0A7A2C]">Auto −{row.rule.amount} {row.rule.mode === "UNDERCUT_PCT" ? "%" : "CHF"}</div> : null}
        {row.mixed ? <div className="text-xs text-amber-700">Prix différents selon la paire</div> : null}
        {aboveMarket && !row.rule ? <div className="text-xs text-amber-700">Au-dessus du marché</div> : null}
      </Td>
      <Td className="min-w-[330px] text-right">
        <PriceControl row={row} disabled={readOnly || saving} onApply={onApply} />
        {row.ourPrice !== null || row.rule ? (
          <button type="button" disabled={readOnly || saving} onClick={() => onApply("CLEAR", "")} className="mt-1 text-xs text-slate-500 underline hover:text-slate-800 disabled:opacity-50">
            Revenir au prix catalogue
          </button>
        ) : null}
      </Td>
    </tr>
  );
}

function SalesView() {
  const [data, setData] = useState<OwnSalesAnswer | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    whGet<OwnSalesAnswer>("own-sales", { limit: 100 }).then(setData).catch(setError);
  }, []);
  const loadMore = async () => {
    if (!data) return;
    setMore(true);
    try {
      const r = await whGet<OwnSalesAnswer>("own-sales", { limit: 100, offset: data.items.length });
      setData({ ...r, items: [...data.items, ...r.items] });
    } catch (e) {
      setError(e);
    } finally {
      setMore(false);
    }
  };
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading />;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card><div className="text-xs text-slate-500">Paires vendues</div><div className="text-2xl font-semibold tabular-nums">{data.total}</div></Card>
        <Card><div className="text-xs text-slate-500">30 derniers jours</div><div className="text-2xl font-semibold tabular-nums">{data.last30Days}</div></Card>
        <Card><div className="text-xs text-slate-500">Chiffre d&apos;affaires enregistré</div><div className="text-2xl font-semibold tabular-nums">{chf(data.revenueChf)}</div></Card>
        <Card><div className="text-xs text-slate-500">Ventes avec un prix</div><div className="text-2xl font-semibold tabular-nums">{data.pricedSales} / {data.total}</div></Card>
      </div>
      <Card flush>
        {data.items.length === 0 ? (
          <EmptyState title="Aucune vente">Les paires de notre stock qui partent apparaîtront ici.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Vendue le</Th>
                  <Th>Article</Th>
                  <Th>Taille</Th>
                  <Th>Canal</Th>
                  <Th>Commande</Th>
                  <Th className="text-right">Prix</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.unitId} className={rowCls}>
                    <Td>{r.soldAt ? fmtDateTime(r.soldAt) : "—"}</Td>
                    <Td>
                      <div className="flex items-center gap-3">
                        <Thumb src={r.itemImageUrl} size={36} />
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-900 dark:text-slate-100">{itemTitle(r.itemBrand, r.itemName)}</div>
                          <div className="font-mono text-xs text-slate-500">{r.itemStyleCode ?? ""}</div>
                        </div>
                      </div>
                    </Td>
                    <Td>{r.itemSizeLabel ?? "—"}</Td>
                    <Td>{r.channel ?? <span className="text-xs text-slate-500">{r.note ?? "—"}</span>}</Td>
                    <Td className="font-mono text-xs">{r.orderRef ?? "—"}</Td>
                    <Td className="text-right tabular-nums">{r.priceChf == null ? <span className="text-slate-400">—</span> : chf(r.priceChf)}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.items.length < data.total ? (
          <div className="border-t border-slate-100 p-3 text-center dark:border-slate-800">
            <Btn onClick={() => void loadMore()} busy={more}>Afficher plus ({data.total - data.items.length})</Btn>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function Screen() {
  const params = useSearchParams();
  const [view, setView] = useState<"prix" | "ventes">(params.get("vue") === "ventes" ? "ventes" : "prix");
  return (
    <div className="space-y-4">
      <Segmented<"prix" | "ventes"> value={view} onChange={setView} options={[{ value: "prix", label: "Prix et stock" }, { value: "ventes", label: "Ventes" }]} />
      {view === "prix" ? <PricesView /> : <SalesView />}
    </div>
  );
}

function PricesView() {
  const wh = useWarehouse();
  const params = useSearchParams();
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [only, setOnly] = useState<Only>(() => (["PRICED", "UNPRICED", "RETURNED"].includes(String(params.get("only"))) ? (params.get("only") as Only) : "ALL"));
  const [items, setItems] = useState<OwnPriceRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<{ tone: "green" | "red"; text: string } | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 4000);
    return () => clearTimeout(t);
  }, [flash]);

  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    whGet<{ items: OwnPriceRow[]; total: number }>("own-prices", { search: term || undefined, only: only === "ALL" ? undefined : only, limit: PAGE })
      .then((r) => {
        if (mine !== seq.current) return;
        setItems(r.items);
        setTotal(r.total);
      })
      .catch((e) => mine === seq.current && setError(e))
      .finally(() => mine === seq.current && setLoading(false));
  }, [term, only, tick]);

  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    try {
      const r = await whGet<{ items: OwnPriceRow[]; total: number }>("own-prices", { search: term || undefined, only: only === "ALL" ? undefined : only, limit: PAGE, offset: items.length });
      setItems((prev) => [...prev, ...r.items]);
      setTotal(r.total);
    } catch (e) {
      setError(e);
    } finally {
      setLoadingMore(false);
    }
  }, [term, only, items.length]);

  const apply = async (itemIds: string[], mode: Mode, value: string) => {
    const bulk = itemIds.length > 1;
    if (bulk) setSaving(true);
    try {
      const r = await whPost<ApplyResult>("own-prices/apply", { opKey: newOpKey("op"), itemIds, mode, value: mode === "CLEAR" ? null : value });
      const done = new Map(r.lines.map((l) => [l.itemId, l]));
      setItems((prev) =>
        prev.map((it) => {
          const l = done.get(it.itemId);
          if (!l) return it;
          if (mode === "CLEAR") return { ...it, ourPrice: null, mixed: false, rule: null, returnedToPrice: 0 };
          if (l.newPublicPrice === null) return it;
          return { ...it, ourPrice: Number(l.newPublicPrice), mixed: false, returnedToPrice: 0, rule: mode === "FIXED" ? null : { mode, amount: num(value) } };
        })
      );
      const skipped = r.lines.filter((l) => l.skipped);
      setFlash({
        tone: r.updated > 0 || mode === "CLEAR" ? "green" : "red",
        text:
          mode === "CLEAR"
            ? `Retour au prix catalogue : ${itemIds.length} modèle${itemIds.length > 1 ? "s" : ""}.`
            : r.updated > 0
              ? `Enregistré : ${r.updated} modèle${r.updated > 1 ? "s" : ""}, ${r.units} paire${r.units > 1 ? "s" : ""}${skipped.length ? ` (${skipped.length} sans prix du marché, inchangé${skipped.length > 1 ? "s" : ""})` : ""}. Galaxus suit dans les minutes qui viennent.`
              : `Inchangé : ${skipped[0]?.skipped ?? "rien à modifier"}.`,
      });
      if (bulk) setSelected(new Set());
    } catch (e) {
      setFlash({ tone: "red", text: errorMessage(e) });
    } finally {
      if (bulk) setSaving(false);
    }
  };

  const priced = items.filter((i) => i.ourPrice !== null).length;
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className="space-y-4">
      <PageHeader
        title="Prix du stock"
        subtitle="Nos propres paires en rayon (stock StockX et retours clients), repricées comme celles d'un déposant : un prix fixe ou « Auto » sous le prix le plus bas du marché. Sans prix de notre part, une paire part au prix catalogue. Un déposant moins cher de la même taille passe avant nous."
      />
      <div className="flex flex-wrap items-center gap-3">
        <input className={inputCls + " w-72"} placeholder="Modèle, marque, code article ou code-barres" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Rechercher" />
        <Segmented<Only>
          value={only}
          onChange={(v) => {
            setOnly(v);
            setSelected(new Set());
          }}
          options={[
            { value: "ALL", label: "Toutes" },
            { value: "PRICED", label: "Avec notre prix" },
            { value: "UNPRICED", label: "Au prix catalogue" },
            { value: "RETURNED", label: "Retours à repricer" },
          ]}
        />
        {!loading ? (
          <span className="text-sm text-slate-500">
            {total} ligne{total > 1 ? "s" : ""} · {priced} avec notre prix sur les {items.length} affichées
          </span>
        ) : null}
      </div>
      {flash ? <Notice tone={flash.tone === "green" ? "green" : "red"}>{flash.text}</Notice> : null}
      {selected.size > 0 ? (
        <Card>
          <div className="flex flex-col items-end gap-2">
            <span className="self-start text-sm font-semibold">
              {selected.size} modèle{selected.size > 1 ? "s" : ""} coché{selected.size > 1 ? "s" : ""} : une même règle pour tous
            </span>
            <PriceControl bulk disabled={wh.readOnly || saving} onApply={(m, v) => void apply([...selected], m, v)} />
            <div className="flex gap-3 self-start">
              <Btn onClick={() => void apply([...selected], "CLEAR", "")} disabled={wh.readOnly || saving}>
                Tous au prix catalogue
              </Btn>
              <Btn variant="ghost" onClick={() => setSelected(new Set())}>
                Décocher
              </Btn>
            </div>
          </div>
        </Card>
      ) : null}
      <ErrorNote error={error} onRetry={() => setTick((t) => t + 1)} />
      <Card flush>
        {loading && items.length === 0 ? (
          <Loading />
        ) : items.length === 0 ? (
          <EmptyState title="Aucune paire de notre stock">Les paires reçues pour notre compte apparaîtront ici.</EmptyState>
        ) : (
          <div className={"overflow-x-auto transition-opacity " + (loading ? "opacity-60" : "")}>
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>
                    <input
                      type="checkbox"
                      checked={items.length > 0 && items.every((i) => selected.has(i.itemId))}
                      onChange={() => setSelected((prev) => (items.every((i) => prev.has(i.itemId)) ? new Set() : new Set(items.map((i) => i.itemId))))}
                      aria-label="Tout cocher"
                    />
                  </Th>
                  <Th>Article</Th>
                  <Th>Taille</Th>
                  <Th className="text-right">Paires</Th>
                  <Th className="text-right">Marché le plus bas</Th>
                  <Th className="text-right">Prix catalogue</Th>
                  <Th className="text-right">Notre prix</Th>
                  <Th className="text-right">Repricer</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <Row key={r.itemId} row={r} readOnly={wh.readOnly} saving={saving} selected={selected.has(r.itemId)} onToggle={() => toggle(r.itemId)} onApply={(m, v) => void apply([r.itemId], m, v)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {items.length < total ? (
          <div className="border-t border-slate-100 p-3 text-center dark:border-slate-800">
            <Btn onClick={() => void loadMore()} busy={loadingMore}>
              Afficher plus ({total - items.length})
            </Btn>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

export default function AdminOwnPricesPage() {
  return (
    <AdminFrame>
      <WarehouseProvider>
        <Suspense fallback={<Loading />}>
          <Screen />
        </Suspense>
      </WarehouseProvider>
    </AdminFrame>
  );
}
