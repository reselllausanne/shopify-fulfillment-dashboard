"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { LotDraftRow } from "@/lib/supplierLots/core";
import type { LotRow } from "@/lib/supplierLots/db";
import { Btn, Card, EmptyState, ErrorNote, Field, Loading, Notice, PageHeader, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "@/app/warehouse/_components/ui";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Fournisseur test (Admin): pairs that stand at a supplier, offered on Galaxus at a typed price and quantity.
 * Paste the supplier's message, check it, put it on sale; then change a price or a quantity, or take a model off.
 */

type Draft = { sku: string; rows: LotDraftRow[]; pairs: number; warnings: string[] };
const API = "/api/admin/supplier-lots";
const VAT = 1.081;
const num = (v: string) => Number(v.trim().replace(",", "."));
const ttc = (ht: number) => (ht > 0 ? `${(ht * VAT).toFixed(2)} TTC` : "");
const smallInput = "h-9 rounded-md border border-slate-300 bg-white px-2 text-right text-sm tabular-nums focus:border-[#02C73A] focus:outline-none dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";

async function call<T>(body?: unknown): Promise<T> {
  const res = await fetch(API, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const json = await res.json().catch(() => ({ ok: false, error: `Réponse illisible (${res.status}).` }));
  if (!json.ok) throw new Error(json.error ?? "Erreur inconnue.");
  return json as T;
}

function DraftCard({ draft, price, onChange }: { draft: Draft; price: string; onChange: (patch: Partial<LotDraftRow>) => void }) {
  const first = draft.rows[0];
  return (
    <Card>
      <div className="flex items-start gap-3">
        <Thumb src={first?.imageUrl} size={64} />
        <div className="min-w-0 flex-1 space-y-2">
          <p className="font-semibold">{draft.sku} · {draft.pairs} paires · {price ? `${price} HT` : "prix à remplir"}</p>
          <div className="grid gap-2 sm:grid-cols-3">
            <Field label="Nom"><input className={inputCls} value={first?.name ?? ""} onChange={(e) => onChange({ name: e.target.value })} /></Field>
            <Field label="Marque"><input className={inputCls} value={first?.brand ?? ""} onChange={(e) => onChange({ brand: e.target.value })} /></Field>
            <Field label="Photo (adresse, JPG ou PNG)"><input className={inputCls} value={first?.imageUrl ?? ""} onChange={(e) => onChange({ imageUrl: e.target.value })} /></Field>
          </div>
        </div>
      </div>
      {draft.warnings.map((w) => <Notice key={w} tone="amber" className="mt-3">{w}</Notice>)}
      <div className="mt-3 overflow-x-auto">
        <table className={tableCls}>
          <thead className={theadCls}><tr><Th>Écrit</Th><Th>Taille EU</Th><Th>Paires</Th><Th>Code-barres</Th><Th>{""}</Th></tr></thead>
          <tbody>
            {draft.rows.map((r, i) => (
              <tr key={i} className={rowCls}>
                <Td>{r.typedSize}</Td><Td className="font-semibold">{r.size}</Td><Td>{r.qty}</Td><Td>{r.gtin ?? "—"}</Td>
                <Td className="text-red-600 dark:text-red-400">{r.problem}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function ModelCard({ rows, busy, onSave }: { rows: LotRow[]; busy: boolean; onSave: (u: { id: string; price?: number; stock?: number }[]) => Promise<void> }) {
  const [edit, setEdit] = useState<Record<string, { price?: string; stock?: string }>>({});
  const [all, setAll] = useState("");
  const updates = rows.flatMap((r) => {
    const e = edit[r.id];
    const price = e?.price !== undefined && num(e.price) !== r.price ? num(e.price) : undefined;
    const stock = e?.stock !== undefined && num(e.stock) !== r.stock ? num(e.stock) : undefined;
    return price === undefined && stock === undefined ? [] : [{ id: r.id, ...(price !== undefined ? { price } : {}), ...(stock !== undefined ? { stock } : {}) }];
  });
  const save = async (u: { id: string; price?: number; stock?: number }[]) => {
    await onSave(u);
    setEdit({});
    setAll("");
  };
  const left = rows.reduce((a, r) => a + r.stock, 0);
  const sold = rows.reduce((a, r) => a + r.sold, 0);
  const set = (id: string, k: "price" | "stock", v: string) => setEdit((p) => ({ ...p, [id]: { ...p[id], [k]: v } }));
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3">
        <Thumb src={rows[0].imageUrl} size={56} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{rows[0].name}</p>
          <p className="text-sm text-slate-500">{rows[0].sku} · {left} paires en vente · {sold} vendues</p>
        </div>
        <label className="flex items-center gap-2 text-sm">Prix HT pour tout
          <input className={`${smallInput} w-24`} inputMode="decimal" value={all} onChange={(e) => { setAll(e.target.value); setEdit((p) => Object.fromEntries(rows.map((r) => [r.id, { ...p[r.id], price: e.target.value || undefined }]))); }} />
        </label>
        <Btn variant="primary" size="sm" busy={busy} disabled={!updates.length} onClick={() => save(updates)}>Enregistrer{updates.length ? ` (${updates.length})` : ""}</Btn>
        <Btn size="sm" disabled={busy || left === 0} onClick={() => { if (window.confirm(`Retirer ${rows[0].sku} de la vente ? Toutes les quantités passent à 0.`)) void save(rows.map((r) => ({ id: r.id, stock: 0 }))); }}>Retirer de la vente</Btn>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className={tableCls}>
          <thead className={theadCls}><tr><Th>Taille</Th><Th>Paires en vente</Th><Th>Prix HT</Th><Th>Prix TTC</Th><Th>Vendues</Th><Th>Code-barres</Th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const price = edit[r.id]?.price ?? String(r.price);
              return (
                <tr key={r.id} className={rowCls}>
                  <Td className="font-semibold">{r.size}</Td>
                  <Td><input aria-label={`Paires en ${r.size}`} className={`${smallInput} w-20`} inputMode="numeric" value={edit[r.id]?.stock ?? String(r.stock)} onChange={(e) => set(r.id, "stock", e.target.value)} /></Td>
                  <Td><input aria-label={`Prix en ${r.size}`} className={`${smallInput} w-24`} inputMode="decimal" value={price} onChange={(e) => set(r.id, "price", e.target.value)} /></Td>
                  <Td className="text-slate-500">{ttc(num(price))}</Td><Td>{r.sold}</Td><Td className="text-slate-500">{r.gtin}</Td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export default function SupplierLotsPage() {
  const [rows, setRows] = useState<LotRow[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [price, setPrice] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [unread, setUnread] = useState<string[]>([]);

  const load = useCallback(() => {
    call<{ rows: LotRow[] }>().then((r) => { setRows(r.rows); setError(null); }).catch(setError);
  }, []);
  useEffect(load, [load]);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try { await f(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const read = () => run(async () => {
    const r = await call<{ lots: Draft[]; unread: string[] }>({ action: "preview", text });
    setDrafts(r.lots);
    setUnread(r.unread);
    if (!r.lots.length) throw new Error("Aucun modèle lu. Écris la référence sur une ligne, puis « taille-quantité ».");
  });
  const draftRows = drafts.flatMap((d) => d.rows);
  const blocked = !draftRows.length || draftRows.some((r) => r.problem) || !(num(price) > 0);
  const sell = () => run(async () => {
    const r = await call<{ rows: LotRow[]; saved: number }>({ action: "save", rows: draftRows.map((d) => ({ ...d, price: num(price) })) });
    setRows(r.rows);
    setDrafts([]);
    setText("");
    setDone(`${r.saved} tailles enregistrées. Stock et prix partent vers Galaxus maintenant ; une nouvelle fiche part avec le fichier produits du jour.`);
  });
  const save = (updates: { id: string; price?: number; stock?: number }[]) => run(async () => {
    const r = await call<{ rows: LotRow[] }>({ action: "update", updates });
    setRows(r.rows);
    setDone("Enregistré. Le changement part vers Galaxus maintenant.");
  });
  const models = useMemo(() => {
    const m = new Map<string, LotRow[]>();
    for (const r of rows ?? []) m.set(r.sku, [...(m.get(r.sku) ?? []), r]);
    return [...m.values()];
  }, [rows]);

  return (
    <AdminFrame>
      <PageHeader title="Fournisseur test" subtitle="Paires qui restent chez un fournisseur, vendues sur Galaxus en livraison normale (dépôt et directe, sans 48 h). Le stock baisse à chaque vente et la paire vendue arrive dans « À acheter »." />
      <div className="space-y-4">
        <ErrorNote error={error} />
        {done ? <Notice tone="green">{done}</Notice> : null}
        <Card>
          <div className="grid gap-3 md:grid-cols-[1fr_220px]">
            <Field label="Liste du fournisseur" hint="La référence sur une ligne, puis une ligne par taille : 40.5-10. Code-barres inconnu : 40.5-10-198720513969.">
              <textarea className={`${inputCls} min-h-[160px] py-2 font-mono`} value={text} onChange={(e) => setText(e.target.value)} placeholder={"L45418700\n37-5\n38-5\n40.5-10"} />
            </Field>
            <div className="space-y-3">
              <Field label="Prix HT par paire" hint={ttc(num(price))}><input className={inputCls} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="189" /></Field>
              <Btn className="w-full" busy={busy} disabled={!text.trim()} onClick={read}>Lire la liste</Btn>
              {drafts.length ? <Btn variant="primary" className="w-full" busy={busy} disabled={blocked} onClick={sell}>Mettre en vente ({draftRows.reduce((a, r) => a + r.qty, 0)} paires)</Btn> : null}
            </div>
          </div>
          {unread.length ? <Notice tone="amber" className="mt-3">Lignes pas comprises : {unread.join(" · ")}</Notice> : null}
        </Card>
        {drafts.map((d, i) => (
          <DraftCard key={d.sku + i} draft={d} price={price} onChange={(patch) => setDrafts((all) => all.map((x, j) => (j === i ? { ...x, rows: x.rows.map((r) => ({ ...r, ...patch })) } : x)))} />
        ))}
        {rows === null && !error ? <Loading /> : null}
        {rows && !models.length ? <EmptyState title="Rien en vente pour l'instant">Colle une liste au-dessus.</EmptyState> : null}
        {models.map((m) => <ModelCard key={m[0].sku} rows={m} busy={busy} onSave={save} />)}
      </div>
    </AdminFrame>
  );
}
