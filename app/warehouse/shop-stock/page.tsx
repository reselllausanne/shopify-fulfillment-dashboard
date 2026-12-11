"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import type { PairCounts, ShopStockGaps, StockGapKind, StockGapRow, StockScope } from "@/lib/warehouse/shopStock";
import { AdminOnly } from "../_components/AdminOnly";
import { whGet } from "../_lib/api";
import { fmtDateTime, itemTitle, plural, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, KpiTile, Loading, Notice, PageHeader, Segmented, Tabs, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

/** What each situation is called on screen, and what it asks for. */
const KIND: Record<StockGapKind, { tab: string; label: string; tone: Tone; help: string }> = {
  NOT_IN_SHOP: { tab: "Pas en boutique", label: "Pas en boutique", tone: "amber", help: "Des paires sont sur les étagères, la boutique n'en affiche aucune." },
  SHOP_SHOWS_LESS: { tab: "La boutique en affiche moins", label: "Boutique : moins", tone: "amber", help: "La boutique affiche moins de paires que les étagères n'en portent." },
  SHOP_SHOWS_MORE: { tab: "La boutique en affiche plus", label: "Boutique : plus", tone: "red", help: "La boutique affiche plus de paires que celles comptées ici : risque de vendre une paire qui n'est pas là." },
  NOT_IN_WAREHOUSE: { tab: "Pas à l'entrepôt", label: "Pas à l'entrepôt", tone: "red", help: "La boutique affiche du stock physique, aucune paire de cet article n'est enregistrée à l'entrepôt : paire à saisir, ou stock affiché à tort." },
  NO_BARCODE: { tab: "Sans code-barres", label: "Sans code-barres", tone: "amber", help: "L'article n'a pas de code-barres à l'entrepôt : il ne peut pas être relié à la boutique." },
  SHOP_NO_BARCODE: { tab: "Boutique sans code-barres", label: "Boutique sans code", tone: "amber", help: "La ligne de la boutique n'a pas de code-barres : elle ne peut pas être reliée à l'entrepôt." },
  SAME: { tab: "Identiques", label: "Identique", tone: "green", help: "Les deux côtés disent la même chose." },
  NOT_COUNTED: { tab: "Non comptées", label: "Non comptée", tone: "slate", help: "Des paires sont là mais ne sont pas comptées dans ce choix, et la boutique n'en affiche pas." },
};
const KIND_ORDER: StockGapKind[] = ["NOT_IN_SHOP", "SHOP_SHOWS_LESS", "SHOP_SHOWS_MORE", "NOT_IN_WAREHOUSE", "NO_BARCODE", "SHOP_NO_BARCODE", "SAME", "NOT_COUNTED"];
type TabId = "GAPS" | StockGapKind;
const IS_GAP = (k: StockGapKind) => k !== "SAME" && k !== "NOT_COUNTED";

const PAGE = 150;
const n = (v: number) => v.toLocaleString("fr-CH");

/** "2 à nous · 1 de déposant · 1 retenue" — only what exists. */
function pairDetail(c: PairCounts): string {
  const own = c.authorizedOwn + c.storageOnlyOwn;
  const partner = c.authorizedPartner + c.storageOnlyPartner;
  const authorized = c.authorizedOwn + c.authorizedPartner;
  const parts: string[] = [];
  if (own > 0) parts.push(`${own} à nous`);
  if (partner > 0) parts.push(`${partner} de ${partner > 1 ? "déposants" : "déposant"}`);
  if (authorized > 0) parts.push(`${authorized} avec droit de vente`);
  if (c.held > 0) parts.push(plural(c.held, "retenue", "retenues"));
  if (c.reserved > 0) parts.push(plural(c.reserved, "réservée", "réservées"));
  return parts.join(" · ");
}

function csvOf(rows: StockGapRow[]): string {
  const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head = ["Situation", "Article", "Pointure", "Code-barres", "Référence boutique", "Comptées à l'entrepôt", "À nous", "De déposants", "Avec droit de vente", "Retenues", "Réservées", "Affichées par la boutique", "Lieux boutique", "Écart"];
  const lines = rows.map((r) =>
    [
      KIND[r.kind].label,
      itemTitle(r.brand, r.name),
      r.sizeLabel,
      r.gtin,
      r.sku,
      r.counted,
      r.warehouse.authorizedOwn + r.warehouse.storageOnlyOwn,
      r.warehouse.authorizedPartner + r.warehouse.storageOnlyPartner,
      r.warehouse.authorizedOwn + r.warehouse.authorizedPartner,
      r.warehouse.held,
      r.warehouse.reserved,
      r.shop.total,
      r.shop.locations.map((l) => `${l.name} ${l.available}`).join(" | "),
      r.gap,
    ]
      .map(cell)
      .join(";")
  );
  // BOM: Excel reads the accents.
  return `﻿${[head.map(cell).join(";"), ...lines].join("\r\n")}`;
}

/** Read only: pairs on the shelves against the physical stock the shop shows. Nothing is changed from here. */
/** Owner only: once the rebuild is done, Shopify stock is pushed from our own database and this comparison is no longer needed. */
export default function WarehouseShopStockPage() {
  return (
    <AdminOnly>
      <ShopStockBoard />
    </AdminOnly>
  );
}

function ShopStockBoard() {
  const [scope, setScope] = useState<StockScope>("ALL");
  const [location, setLocation] = useState("");
  const [tab, setTab] = useState<TabId>("GAPS");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const gaps = useLoad<ShopStockGaps>(() => whGet("shop-stock/gaps", { scope, location: location || undefined }), [scope, location]);
  const d = gaps.data;

  const filtered = useMemo(() => {
    if (!d?.available) return [];
    const q = search.trim().toLowerCase();
    return d.rows.filter((r) => {
      if (tab === "GAPS" ? !IS_GAP(r.kind) : r.kind !== tab) return false;
      if (!q) return true;
      return [r.brand, r.name, r.sizeLabel, r.gtin, r.sku].some((v) => String(v ?? "").toLowerCase().includes(q));
    });
  }, [d, tab, search]);

  const download = () => {
    const url = URL.createObjectURL(new Blob([csvOf(filtered)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `ecarts-entrepot-boutique-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const header = (
    <PageHeader
      title="Écarts avec la boutique"
      subtitle="Les paires sur les étagères, comparées au stock physique que la boutique affiche. Lecture seule : rien n'est modifié d'ici."
      actions={
        <Btn onClick={() => void gaps.reload()} busy={gaps.loading && Boolean(d)}>
          Actualiser
        </Btn>
      }
    />
  );

  if (!d) {
    return (
      <div>
        {header}
        {gaps.error ? <ErrorNote error={gaps.error} onRetry={() => void gaps.reload()} /> : <Loading label="Comparaison en cours…" />}
      </div>
    );
  }

  if (!d.available) {
    return (
      <div>
        {header}
        <Notice tone="amber" className="mb-4">
          {d.reason}
        </Notice>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <KpiTile label="Paires contrôlées sur place" value={n(d.onSite.all)} href="/warehouse/stock" />
          <KpiTile label="Dont à nous" value={n(d.onSite.own)} />
          <KpiTile label="Avec droit de vente" value={n(d.onSite.authorized)} />
          <KpiTile label="Retenues ou réservées" value={n(d.onSite.held + d.onSite.reserved)} />
        </div>
      </div>
    );
  }

  const t = d.totals;
  const gapArticles = KIND_ORDER.filter(IS_GAP).reduce((sum, k) => sum + t.byKind[k].articles, 0);
  const stale = Date.now() - new Date(d.seenAt).getTime() > 24 * 3_600_000;
  const tabs: { id: TabId; label: string; count?: number; tone?: Tone }[] = [
    { id: "GAPS", label: "Tous les écarts", count: gapArticles, tone: gapArticles > 0 ? "amber" : "green" },
    ...KIND_ORDER.filter((k) => t.byKind[k].articles > 0 || k === tab).map((k) => ({ id: k as TabId, label: KIND[k].tab, count: t.byKind[k].articles, tone: KIND[k].tone })),
  ];
  const visible = filtered.slice(0, shown);

  return (
    <div>
      {header}

      {t.onSite.authorized === 0 && t.onSite.all > 0 ? (
        <Notice tone="amber" className="mb-4">
          Aucune paire n&apos;a le droit de vente à l&apos;entrepôt : les {n(t.onSite.all)} paires contrôlées sont en « stockage seul » ({n(t.onSite.own)} à nous, {n(t.onSite.all - t.onSite.own)} de déposants).
          Tant que ce droit n&apos;est pas donné, publier le stock de l&apos;entrepôt vers la boutique ne mettrait rien en vente.
        </Notice>
      ) : null}
      {stale ? (
        <Notice tone="red" className="mb-4">
          Le stock de la boutique n&apos;a pas été relu depuis le {fmtDateTime(d.seenAt)} : les écarts ci-dessous peuvent être dépassés.
        </Notice>
      ) : null}

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-500 dark:text-slate-400">Paires comptées à l&apos;entrepôt</div>
          <Segmented<StockScope>
            value={scope}
            onChange={(v) => {
              setScope(v);
              setShown(PAGE);
            }}
            options={[
              { value: "ALL", label: `Toutes (${n(t.onSite.all)})` },
              { value: "OWN", label: `Les nôtres (${n(t.onSite.own)})` },
              { value: "AUTHORIZED", label: `Avec droit de vente (${n(t.onSite.authorized)})` },
            ]}
          />
        </div>
        <label className="block w-72">
          <span className="mb-1 block text-xs font-semibold text-slate-500 dark:text-slate-400">Lieu de la boutique</span>
          <select
            className={inputCls}
            value={location}
            onChange={(e) => {
              setLocation(e.target.value);
              setShown(PAGE);
            }}
          >
            <option value="">Tous les lieux physiques ({n(d.locations.reduce((s, l) => s + l.available, 0))})</option>
            {d.locations.map((l) => (
              <option key={l.name} value={l.name}>
                {l.name} ({n(l.available)})
              </option>
            ))}
          </select>
        </label>
        <p className="pb-2 text-xs text-slate-500 dark:text-slate-400">Stock de la boutique lu le {fmtDateTime(d.seenAt)}. Une paire réservée pour une commande n&apos;est jamais comptée.</p>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <KpiTile label="Comptées à l'entrepôt" value={n(t.warehouseCounted)} sub={t.onSite.held + t.onSite.reserved > 0 ? `${n(t.onSite.held)} retenues, ${n(t.onSite.reserved)} réservées en plus` : undefined} href="/warehouse/stock" />
        <KpiTile label="Affichées par la boutique" value={n(t.shopShown)} sub={d.location ?? "Tous les lieux physiques"} />
        <KpiTile label="Sur les étagères, pas affichées" value={n(t.pairsMissingInShop)} tone={t.pairsMissingInShop > 0 ? "amber" : "green"} sub="Paires que la boutique ne propose pas" />
        <KpiTile label="Affichées, pas comptées ici" value={n(t.pairsTooManyInShop)} tone={t.pairsTooManyInShop > 0 ? "red" : "green"} sub="Risque de vendre une paire absente" />
      </div>

      <Card
        flush
        title={tab === "GAPS" ? "Tous les écarts" : KIND[tab].tab}
        subtitle={tab === "GAPS" ? "Chaque ligne est un article (un modèle dans une pointure)." : KIND[tab].help}
        actions={
          <>
            <div className="w-64">
              <input
                className={inputCls}
                placeholder="Modèle, code-barres, référence"
                aria-label="Chercher dans la liste"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setShown(PAGE);
                }}
              />
            </div>
            <Btn onClick={download} disabled={filtered.length === 0}>
              Télécharger la liste
            </Btn>
          </>
        }
      >
        <div className="px-4 pt-2">
          <Tabs<TabId>
            tabs={tabs}
            value={tab}
            onChange={(id) => {
              setTab(id);
              setShown(PAGE);
            }}
          />
        </div>
        {filtered.length === 0 ? (
          <div className="p-4">
            <EmptyState title={search.trim() ? "Aucun article ne correspond à cette recherche." : tab === "GAPS" ? "Aucun écart : l'entrepôt et la boutique disent la même chose." : "Aucun article dans cette situation."} />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th />
                  <Th>Article</Th>
                  <Th>Situation</Th>
                  <Th className="text-right">Entrepôt</Th>
                  <Th className="text-right">Boutique</Th>
                  <Th className="text-right">Écart</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => {
                  const detail = pairDetail(r.warehouse);
                  return (
                    <tr key={r.key} className={rowCls + " hover:bg-slate-50/70 dark:hover:bg-slate-800/40"}>
                      <Td className="w-14">
                        <Thumb src={r.imageUrl} size={44} />
                      </Td>
                      <Td>
                        <div className="font-medium text-slate-900 dark:text-slate-100">
                          {itemTitle(r.brand, r.name)}
                          {r.sizeLabel ? <span className="ml-2 text-slate-500 dark:text-slate-400">{r.sizeLabel}</span> : null}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{[r.gtin, r.sku].filter(Boolean).join(" · ") || "Sans code-barres"}</div>
                      </Td>
                      <Td>
                        <Chip tone={KIND[r.kind].tone} title={KIND[r.kind].help}>
                          {KIND[r.kind].label}
                        </Chip>
                      </Td>
                      <Td className="text-right">
                        <div className="font-semibold tabular-nums">{n(r.counted)}</div>
                        {detail ? <div className="text-xs text-slate-500 dark:text-slate-400">{detail}</div> : null}
                      </Td>
                      <Td className="text-right">
                        <div className="font-semibold tabular-nums">{n(r.shop.total)}</div>
                        {r.shop.locations.length > 0 ? <div className="text-xs text-slate-500 dark:text-slate-400">{r.shop.locations.map((l) => `${l.name} ${l.available}`).join(" · ")}</div> : null}
                      </Td>
                      <Td className="text-right">
                        <span className={"font-semibold tabular-nums " + (r.gap > 0 ? "text-amber-600 dark:text-amber-400" : r.gap < 0 ? "text-red-600 dark:text-red-400" : "text-slate-500")}>
                          {r.gap > 0 ? `+${n(r.gap)}` : r.gap < 0 ? `−${n(-r.gap)}` : "0"}
                        </span>
                      </Td>
                      <Td className="text-right">
                        {r.itemId && r.gtin ? (
                          <Link className="text-sm font-semibold underline" href={`/warehouse/stock?search=${encodeURIComponent(r.gtin)}`}>
                            Voir les paires
                          </Link>
                        ) : null}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {filtered.length > visible.length ? (
          <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <span>
              {n(visible.length)} articles affichés sur {n(filtered.length)}.
            </span>
            <Btn onClick={() => setShown((v) => v + PAGE)}>Afficher la suite</Btn>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
