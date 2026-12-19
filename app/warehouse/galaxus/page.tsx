"use client";

import { useMemo, useState } from "react";
import type { WarehouseGalaxusLine, WarehouseGalaxusReport } from "@/lib/warehouseCatalog/report";
import type { GalaxusState } from "@/lib/warehouseCatalog/plan";
import { AdminOnly } from "../_components/AdminOnly";
import { whGet } from "../_lib/api";
import { fmtDateTime, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Chip, EmptyState, ErrorNote, KpiTile, Loading, Notice, PageHeader, Tabs, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

/** Each state, as a person reads it. Nothing on the shelf is left without one. */
const STATE: Record<GalaxusState, { label: string; tone: Tone; help: string }> = {
  LIVE: { label: "En vente", tone: "green", help: "L'article est sur Galaxus avec nos paires." },
  WAITING: { label: "En route", tone: "blue", help: "Notre fiche est prête ou envoyée : Galaxus l'affiche après le prochain fichier produit (chaque nuit)." },
  MISSING_DATA: { label: "Données manquantes", tone: "amber", help: "Photo, marque, nom ou prix manquent. La recherche en ligne tourne toute seule ; ce qui reste demande une saisie." },
  BLOCKED: { label: "Bloqué", tone: "red", help: "Une règle d'assortiment Galaxus l'écarte. La raison et le réglage qui la lève sont indiqués." },
  NOT_SELLABLE: { label: "Pas vendable", tone: "slate", help: "Aucune paire n'est vendable (prix du déposant absent, réservée, contrôle…)." },
};
const ORDER: GalaxusState[] = ["MISSING_DATA", "BLOCKED", "NOT_SELLABLE", "WAITING", "LIVE"];
type TabId = "PROBLEMS" | GalaxusState;
const n = (v: number) => v.toLocaleString("fr-CH");

function csvOf(rows: WarehouseGalaxusLine[]): string {
  const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head = ["État", "Raison", "Détail", "Article", "Code-barres", "Propriétaires", "Paires", "Vendables", "Clé Galaxus", "Recherche en ligne"];
  const lines = rows.map((r) =>
    [STATE[r.state]?.label ?? r.state, r.reason, r.detail, r.name, r.gtin, r.owners.join(" "), r.pairs, r.sellableQty, r.liveKey ?? r.whsKey, r.enrichment ? `${r.enrichment.status} ${r.enrichment.sources ?? ""}` : ""]
      .map(cell)
      .join(";")
  );
  return `﻿${[head.map(cell).join(";"), ...lines].join("\r\n")}`;
}

export default function WarehouseGalaxusPage() {
  return (
    <AdminOnly>
      <Board />
    </AdminOnly>
  );
}

function Board() {
  const report = useLoad<WarehouseGalaxusReport>(() => whGet("market-catalog"), [], { intervalMs: 120_000 });
  const [tab, setTab] = useState<TabId>("PROBLEMS");
  const [owner, setOwner] = useState("");
  const [search, setSearch] = useState("");
  const d = report.data;

  const owners = useMemo(() => [...new Set((d?.lines ?? []).flatMap((l) => l.owners))].sort(), [d]);
  const totals = useMemo(() => {
    const t = Object.fromEntries(ORDER.map((s) => [s, { barcodes: 0, pairs: 0 }])) as Record<GalaxusState, { barcodes: number; pairs: number }>;
    for (const l of d?.lines ?? []) {
      if (owner && !l.owners.includes(owner)) continue;
      t[l.state].barcodes += 1;
      t[l.state].pairs += l.pairs;
    }
    return t;
  }, [d, owner]);
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (d?.lines ?? []).filter((l) => {
      if (tab === "PROBLEMS" ? l.state === "LIVE" || l.state === "WAITING" : l.state !== tab) return false;
      if (owner && !l.owners.includes(owner)) return false;
      if (!q) return true;
      return [l.name, l.gtin, l.reason, l.detail, l.liveKey, l.whsKey].some((v) => String(v ?? "").toLowerCase().includes(q));
    });
  }, [d, tab, owner, search]);

  const download = () => {
    const url = URL.createObjectURL(new Blob([csvOf(rows)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `entrepot-galaxus-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const header = (
    <PageHeader
      title="Sur Galaxus"
      subtitle="Chaque article sur nos étagères : en vente sur Galaxus, ou pourquoi pas. Lecture seule."
      actions={
        <Btn onClick={() => void report.reload()} busy={report.loading && Boolean(d)}>
          Actualiser
        </Btn>
      }
    />
  );
  if (!d) return <div>{header}{report.error ? <ErrorNote error={report.error} onRetry={() => void report.reload()} /> : <Loading />}</div>;
  if (!d.available) return <div>{header}<Notice tone="amber">{d.reason}</Notice></div>;

  const problems = totals.MISSING_DATA.pairs + totals.BLOCKED.pairs + totals.NOT_SELLABLE.pairs;
  return (
    <div>
      {header}
      {d.mode !== "live" ? (
        <Notice tone="amber" className="mb-3">
          Mode {d.mode === "shadow" ? "simulation" : "éteint"} : les fiches entrepôt ne sont pas encore envoyées à Galaxus. Les états disent ce qui se passerait.
        </Notice>
      ) : null}
      {d.lastError ? (
        <Notice tone="red" className="mb-3">
          Dernier passage avec erreur : {d.lastError}
        </Notice>
      ) : null}
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
        {ORDER.map((s) => (
          <KpiTile key={s} label={STATE[s].label} value={`${n(totals[s].pairs)} paires`} sub={`${n(totals[s].barcodes)} articles`} tone={STATE[s].tone} />
        ))}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Tabs<TabId>
          value={tab}
          onChange={setTab}
          tabs={[{ id: "PROBLEMS", label: `À régler (${n(problems)} paires)` }, ...ORDER.map((s) => ({ id: s as TabId, label: STATE[s].label }))]}
        />
        <select className={inputCls + " w-auto"} value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Tous les propriétaires</option>
          {owners.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        <input className={inputCls + " w-64"} placeholder="Article, code-barres, raison…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Btn onClick={download}>CSV</Btn>
        <span className="text-xs text-slate-500">Dernier passage : {fmtDateTime(d.lastRunAt)}</span>
      </div>
      {tab !== "PROBLEMS" ? <p className="mb-2 text-sm text-slate-600">{STATE[tab].help}</p> : null}
      {rows.length === 0 ? (
        <EmptyState title="Rien ici" />
      ) : (
        <div className="overflow-x-auto">
          <table className={tableCls}>
            <thead className={theadCls}>
              <tr>
                <Th>État</Th>
                <Th>Article</Th>
                <Th>Paires</Th>
                <Th>Pourquoi</Th>
                <Th>Galaxus</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.gtinKey} className={rowCls}>
                  <Td>
                    <Chip tone={STATE[l.state].tone}>{STATE[l.state].label}</Chip>
                  </Td>
                  <Td>
                    <div className="font-medium">{l.name}</div>
                    <div className="text-xs text-slate-500">
                      {l.gtin || "sans code-barres"} · {l.owners.join(", ")}
                    </div>
                  </Td>
                  <Td>
                    {n(l.sellableQty)} / {n(l.pairs)}
                  </Td>
                  <Td>
                    <div>{l.reason ?? "—"}</div>
                    {l.detail ? <div className="text-xs text-slate-500">{l.detail}</div> : null}
                    {l.enrichment ? (
                      <div className="text-xs text-slate-400">
                        Recherche en ligne : {l.enrichment.status}
                        {l.enrichment.sources ? ` (${l.enrichment.sources})` : ""} · {fmtDateTime(l.enrichment.lastTriedAt)}
                      </div>
                    ) : null}
                  </Td>
                  <Td className="text-xs">{l.liveKey ?? l.whsKey ?? "—"}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
