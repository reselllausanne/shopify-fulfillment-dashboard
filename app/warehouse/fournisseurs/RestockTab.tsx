"use client";

import { useMemo, useState } from "react";
import type { RestockItem, RestockResult } from "@/lib/supplierOrders/restock";
import { catalogSizeKey, gtinKey, modelCode, type CatalogProduct } from "@/lib/supplierOrders/restockSizes";
import { sizeValue } from "@/lib/supplierOrders/message";
import { Btn, Chip, EmptyState, ErrorNote, Loading, Notice, Thumb, cx, inputCls } from "../_components/ui";
import { soFetch } from "./client";

/**
 * « Réassort du stock » of the supplier-order picker. Théo 26.12:
 * - one card per model with its sizes in a grid, the size written large (it was hidden behind « 14 en rayon » chips);
 * - « Autres tailles » adds the sizes of the site and of the StockX catalogue we do not hold (Essentials hoodie XXS),
 *   « Chercher sur le site » a model we never held, and a size can still be typed by hand.
 */

export type RestockLine = { productName: string; sizeLabel: string | null; gtin: string | null; sku: string | null; imageUrl: string | null };
export type RestockPick = { n: number; line: RestockLine };
type Picks = Record<string, RestockPick>;

type Source = "stock" | "site" | "stockx" | "hand";
type Cell = { key: string; label: string; line: RestockLine; source: Source; onShelf: number; received: number; ordered: number };
type Group = { key: string; title: string; brand: string | null; styleCode: string | null; imageUrl: string | null; status: string | null; cells: Cell[]; alsoInStock?: boolean };

const matches = (q: string, values: (string | null | undefined)[]) => !q || values.some((v) => String(v ?? "").toLowerCase().includes(q));
/** "EU 42" reads "42" in the grid; the line keeps the full label. */
const shortSize = (label: string | null) => String(label ?? "").replace(/^EU\s+/i, "").trim() || "Unique";
const sortCells = (cells: Cell[]) => [...cells].sort((a, b) => sizeValue(a.label) - sizeValue(b.label) || a.label.localeCompare(b.label));
const modelOf = (i: RestockItem) => modelCode(i.styleCode, i.sizeLabel);
const groupKeyOf = (i: RestockItem) => {
  const code = modelOf(i);
  return code ? `s:${code}` : `n:${i.name.trim().toLowerCase()}`;
};

function stockCell(i: RestockItem): Cell {
  return {
    key: `item:${i.itemId}`,
    label: shortSize(i.sizeLabel),
    line: { productName: i.name, sizeLabel: i.sizeLabel, gtin: i.gtin, sku: modelOf(i), imageUrl: i.imageUrl },
    source: "stock",
    onShelf: i.onShelf,
    received: i.received,
    ordered: i.ordered,
  };
}

/** The sizes of a catalogue product a group does not have yet (same barcode or same size count once). */
function catalogCells(product: CatalogProduct, have: Cell[], title: string, imageUrl: string | null, byGtin: Map<string, RestockItem>): Cell[] {
  const gtins = new Set(have.map((c) => gtinKey(c.line.gtin)).filter(Boolean));
  const labels = new Set(have.map((c) => catalogSizeKey(c.label)));
  const out: Cell[] = [];
  for (const s of product.sizes) {
    const g = gtinKey(s.gtin);
    if ((g && gtins.has(g)) || labels.has(catalogSizeKey(s.sizeLabel))) continue;
    const held = g ? byGtin.get(g) : undefined;
    out.push(
      held
        ? stockCell(held)
        : {
            key: `site:${s.key}`,
            label: shortSize(s.sizeLabel),
            line: { productName: title, sizeLabel: s.sizeLabel, gtin: s.gtin, sku: modelCode(s.sku, s.sizeLabel), imageUrl },
            source: s.onSite ? "site" : "stockx",
            onShelf: 0,
            received: 0,
            ordered: 0,
          }
    );
    if (g) gtins.add(g);
    labels.add(catalogSizeKey(s.sizeLabel));
  }
  return out;
}

function handCell(group: Group, label: string): Cell {
  const first = group.cells[0]?.line;
  return {
    key: `hand:${group.key}:${label.toUpperCase()}`,
    label,
    line: { productName: first?.productName ?? group.title, sizeLabel: label, gtin: null, sku: group.styleCode, imageUrl: group.imageUrl },
    source: "hand",
    onShelf: 0,
    received: 0,
    ordered: 0,
  };
}

type Lookup = { loading: boolean; error: string | null; product: CatalogProduct | null; none?: boolean };

export function RestockTab({
  stock,
  query,
  onlyMany,
  picks,
  customers,
  onPick,
}: {
  stock: { data: RestockResult | null; error: unknown; loading: boolean; reload: () => Promise<void> };
  query: string;
  onlyMany: boolean;
  picks: Picks;
  /** Customer pairs already picked in the other tab, by barcode: they come on top of the quantity typed here. */
  customers: Map<string, number>;
  onPick: (key: string, pick: RestockPick) => void;
}) {
  const q = query.trim().toLowerCase();
  /** « Autres tailles » answers per stock group. */
  const [more, setMore] = useState<Record<string, Lookup>>({});
  /** Sizes typed by hand per group. */
  const [hand, setHand] = useState<Record<string, string[]>>({});
  const [handDraft, setHandDraft] = useState<Record<string, string>>({});
  /** « Chercher sur le site » results. */
  const [found, setFound] = useState<{ q: string; loading: boolean; error: string | null; products: CatalogProduct[] } | null>(null);

  const items = useMemo(() => stock.data?.items ?? [], [stock.data]);
  const byGtin = useMemo(() => new Map(items.filter((i) => i.gtin).map((i) => [gtinKey(i.gtin), i] as const)), [items]);

  const stockGroups = useMemo(() => {
    const groups = new Map<string, Group>();
    for (const i of items) {
      const key = groupKeyOf(i);
      let g = groups.get(key);
      if (!g) {
        g = { key, title: i.name, brand: i.brand, styleCode: modelOf(i), imageUrl: i.imageUrl, status: null, cells: [] };
        groups.set(key, g);
      }
      if (!g.imageUrl && i.imageUrl) g.imageUrl = i.imageUrl;
      g.cells.push(stockCell(i));
    }
    for (const g of groups.values()) {
      const lookup = more[g.key];
      if (lookup?.product) g.cells.push(...catalogCells(lookup.product, g.cells, g.title, g.imageUrl, new Map()));
      for (const label of hand[g.key] ?? []) if (!g.cells.some((c) => catalogSizeKey(c.label) === catalogSizeKey(label))) g.cells.push(handCell(g, label));
      g.cells = sortCells(g.cells);
    }
    return [...groups.values()];
  }, [items, more, hand]);

  const visible = useMemo(
    () =>
      stockGroups.filter((g) => {
        const picked = g.cells.some((c) => (picks[c.key]?.n ?? 0) > 0);
        // « Stocked in several pieces » counts the model, all sizes together (one piece per size is still a restock).
        const pieces = g.cells.reduce((s, c) => s + c.received, 0);
        if (onlyMany && !picked && pieces <= 1 && !more[g.key]?.product && !hand[g.key]?.length) return false;
        return picked || matches(q, [g.title, g.brand, g.styleCode, ...g.cells.flatMap((c) => [c.label, c.line.gtin])]);
      }),
    [stockGroups, q, onlyMany, picks, more, hand]
  );

  const siteGroups = useMemo(() => {
    if (!found) return [];
    const stockKeys = new Set(stockGroups.map((g) => g.key));
    return found.products.map((p): Group => {
      const g: Group = { key: `site:${p.key}`, title: p.title, brand: null, styleCode: p.styleCode, imageUrl: p.imageUrl, status: p.status, cells: [] };
      g.cells = catalogCells(p, [], p.title, p.imageUrl, byGtin);
      for (const label of hand[g.key] ?? []) if (!g.cells.some((c) => catalogSizeKey(c.label) === catalogSizeKey(label))) g.cells.push(handCell(g, label));
      g.cells = sortCells(g.cells);
      return { ...g, alsoInStock: Boolean(p.styleCode && stockKeys.has(`s:${p.styleCode}`)) };
    });
  }, [found, byGtin, stockGroups, hand]);

  const loadMore = async (g: Group) => {
    const gtin = g.cells.find((c) => c.line.gtin)?.line.gtin ?? "";
    const params = new URLSearchParams(gtin ? { gtin } : g.styleCode ? { style: g.styleCode } : { q: g.title });
    setMore((m) => ({ ...m, [g.key]: { loading: true, error: null, product: null } }));
    try {
      let r = await soFetch<{ products: CatalogProduct[] }>(`/restock/catalog?${params}`);
      // The barcode left the site: try the style code, then the name.
      if (!r.products.length && gtin && g.styleCode) r = await soFetch<{ products: CatalogProduct[] }>(`/restock/catalog?${new URLSearchParams({ style: g.styleCode })}`);
      const wanted = new Set(g.cells.map((c) => gtinKey(c.line.gtin)).filter(Boolean));
      const product = r.products.find((p) => p.sizes.some((s) => wanted.has(gtinKey(s.gtin)))) ?? r.products[0] ?? null;
      setMore((m) => ({ ...m, [g.key]: { loading: false, error: null, product, none: !product } }));
    } catch (err) {
      setMore((m) => ({ ...m, [g.key]: { loading: false, error: (err as Error).message, product: null } }));
    }
  };

  const searchSite = async () => {
    const text = query.trim();
    if (text.length < 2) return;
    setFound({ q: text, loading: true, error: null, products: [] });
    try {
      const r = await soFetch<{ products: CatalogProduct[] }>(`/restock/catalog?${new URLSearchParams({ q: text })}`);
      setFound({ q: text, loading: false, error: null, products: r.products });
    } catch (err) {
      setFound({ q: text, loading: false, error: (err as Error).message, products: [] });
    }
  };

  const addHand = (g: Group) => {
    const label = (handDraft[g.key] ?? "").replace(/\s+/g, " ").trim().slice(0, 20);
    if (!label) return;
    setHand((h) => ({ ...h, [g.key]: [...(h[g.key] ?? []), label] }));
    setHandDraft((d) => ({ ...d, [g.key]: "" }));
  };

  const setQty = (c: Cell, value: string) => {
    const n = Math.max(0, Math.min(999, Math.floor(Number(value) || 0)));
    onPick(c.key, { n, line: c.line });
  };

  const card = (g: Group, fromSite: boolean) => {
    const lookup = more[g.key];
    const held = g.cells.reduce((s, c) => s + (c.source === "stock" ? c.onShelf : 0), 0);
    return (
      <div key={g.key} className="space-y-2 p-3">
        <div className="flex items-start gap-3">
          <Thumb src={g.imageUrl} size={44} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium leading-snug text-slate-900 dark:text-slate-100">{g.title}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              {g.styleCode ? <span className="font-mono">{g.styleCode}</span> : null}
              {!fromSite ? <span>{held ? `${held} en stock` : "plus en stock"}</span> : null}
              {fromSite && g.status && g.status !== "ACTIVE" ? <Chip tone="amber">plus en ligne</Chip> : null}
              {fromSite && !g.status ? <Chip tone="amber">catalogue StockX</Chip> : null}
              {fromSite && g.alsoInStock ? <Chip tone="slate">aussi dans le stock</Chip> : null}
            </div>
          </div>
          {!fromSite ? (
            <Btn size="sm" busy={lookup?.loading} disabled={Boolean(lookup?.product)} onClick={() => void loadMore(g)}>
              {lookup?.product ? "Tailles ajoutées" : "Autres tailles"}
            </Btn>
          ) : null}
        </div>
        {lookup?.error ? <Notice tone="red">{lookup.error}</Notice> : null}
        {lookup?.none ? <Notice tone="amber">Modèle introuvable sur le site et dans le catalogue StockX : taper la taille à la main.</Notice> : null}
        <div className="flex flex-wrap gap-2">
          {g.cells.map((c) => {
            const n = picks[c.key]?.n ?? 0;
            const sold = customers.get(gtinKey(c.line.gtin)) ?? 0;
            return (
              <label
                key={c.key}
                className={cx(
                  "flex w-[5.5rem] flex-col rounded-lg border p-1.5",
                  n > 0 ? "border-[#02C73A] bg-green-50 dark:bg-green-950/30" : "border-slate-200 dark:border-slate-700",
                  c.source !== "stock" && n === 0 ? "border-dashed" : null
                )}
              >
                <span className="text-center text-lg font-semibold leading-tight text-slate-900 dark:text-slate-100">{c.label}</span>
                <span
                  className={cx(
                    "text-center text-[11px] leading-tight",
                    c.source === "stock" && c.onShelf > 0 ? "text-green-700 dark:text-green-400" : c.source === "stockx" ? "text-amber-700 dark:text-amber-400" : "text-slate-500 dark:text-slate-400"
                  )}
                >
                  {c.source === "stock" ? `${c.onShelf} en stock` : c.source === "site" ? "pas en stock" : c.source === "stockx" ? "pas sur le site" : "à la main"}
                </span>
                {c.ordered ? <span className="text-center text-[11px] leading-tight text-blue-700 dark:text-blue-400">{`${c.ordered} à acheter`}</span> : null}
                <input
                  type="number"
                  min={0}
                  max={999}
                  inputMode="numeric"
                  aria-label={`Quantité à recommander : ${g.title}, taille ${c.label}`}
                  className={cx(inputCls, "mt-1 min-h-[36px] px-1 text-center")}
                  value={n ? String(n) : ""}
                  placeholder="0"
                  onChange={(e) => setQty(c, e.target.value)}
                />
                {sold ? (
                  <span className="mt-1 text-center text-[11px] font-medium leading-tight text-blue-700 dark:text-blue-400">{`${n ? "+ " : ""}${sold} ${sold > 1 ? "vendues" : "vendue"}${n ? ` = ${n + sold}` : ""}`}</span>
                ) : null}
              </label>
            );
          })}
          <div className="flex w-[5.5rem] flex-col justify-end gap-1 rounded-lg border border-dashed border-slate-200 p-1.5 dark:border-slate-700">
            <input
              className={cx(inputCls, "min-h-[36px] px-1 text-center")}
              value={handDraft[g.key] ?? ""}
              placeholder="Taille"
              aria-label={`Autre taille : ${g.title}`}
              onChange={(e) => setHandDraft((d) => ({ ...d, [g.key]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addHand(g);
                }
              }}
            />
            <Btn size="sm" disabled={!(handDraft[g.key] ?? "").trim()} onClick={() => addHand(g)}>
              + taille
            </Btn>
          </div>
        </div>
      </div>
    );
  };

  return (
    <>
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Notre stock (pas celui des déposants), modèle par modèle : taper la quantité sous la taille. « Autres tailles » : les tailles du site et de StockX qu&apos;on n&apos;a
        pas. Un modèle jamais eu : taper son nom, puis « Chercher sur le site ». Tout part comme réassort, sans commande client.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Btn size="sm" disabled={query.trim().length < 2} busy={found?.loading} onClick={() => void searchSite()}>
          {query.trim().length < 2 ? "Chercher sur le site (taper un nom)" : `Chercher « ${query.trim().slice(0, 40)} » sur le site`}
        </Btn>
        {found && !found.loading ? (
          <Btn size="sm" variant="ghost" onClick={() => setFound(null)}>
            Fermer la recherche
          </Btn>
        ) : null}
      </div>
      {found?.error ? <Notice tone="red">{found.error}</Notice> : null}
      {found && !found.loading && !found.error ? (
        found.products.length ? (
          <div className="rounded-lg border border-blue-200 dark:border-blue-900">
            <div className="border-b border-blue-200 px-3 py-2 text-xs font-medium text-blue-800 dark:border-blue-900 dark:text-blue-300">{`Sur le site : « ${found.q} »`}</div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">{siteGroups.map((g) => card(g, true))}</div>
          </div>
        ) : (
          <Notice tone="amber">{`Rien sur le site pour « ${found.q} » : essayer la référence (ex. 192SU242051F) ou un autre mot.`}</Notice>
        )
      ) : null}
      {stock.loading && !stock.data ? <Loading label="Lecture du stock de l'entrepôt…" /> : null}
      <ErrorNote error={stock.error} onRetry={() => void stock.reload()} />
      {stock.data && !visible.length ? <EmptyState title="Aucun article du stock">{q ? "Rien ne correspond au filtre : « Chercher sur le site »." : "Aucun article de notre stock."}</EmptyState> : null}
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">{visible.slice(0, 150).map((g) => card(g, false))}</div>
      {visible.length > 150 ? <p className="text-xs text-slate-500 dark:text-slate-400">{`${visible.length - 150} autres modèles : affiner le filtre.`}</p> : null}
    </>
  );
}
