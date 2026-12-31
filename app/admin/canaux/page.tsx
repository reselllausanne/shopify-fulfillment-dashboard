"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { Channel } from "@/lib/channelSwitch/blocks";
import type { ChannelState, ProductView } from "@/lib/channelSwitch/products";
import type { Show } from "@/lib/channelSwitch/service";
import { Btn, Card, EmptyState, ErrorNote, Loading, Notice, PageHeader, Segmented, Td, Th, Thumb, cx, inputCls, rowCls, tableCls, theadCls } from "@/app/warehouse/_components/ui";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Où c'est en vente (Admin): one line per product, one switch per channel. The text under a switch is what the
 * channel really shows now, not what was asked.
 */
const API = "/api/admin/channels";
const COLUMNS: { channel: Channel; label: string }[] = [
  { channel: "GALAXUS", label: "Galaxus" },
  { channel: "SHOPIFY", label: "mon site" },
  { channel: "DECATHLON", label: "Decathlon" },
];
const SHOWS: { value: Show; label: string }[] = [
  { value: "ALL", label: "Tout le stock" },
  { value: "NOT_GALAXUS", label: "Pas sur Galaxus" },
  { value: "NOT_SHOPIFY", label: "Pas sur mon site" },
  { value: "NOT_DECATHLON", label: "Pas sur Decathlon" },
  { value: "REMOVED", label: "Retirés" },
];
const TEXT: Record<ChannelState["state"], string> = {
  ON: "text-[#0A7A2C] dark:text-emerald-400",
  OFF: "text-slate-500 dark:text-slate-400",
  MOVING: "text-sky-700 dark:text-sky-300",
  NOT: "text-amber-700 dark:text-amber-400",
};
const ownerName = (key: string) => (key === "OWN" ? "À nous" : key);

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const json = await res.json().catch(() => ({ ok: false, error: `Réponse illisible (${res.status}).` }));
  if (!json.ok) throw new Error(json.error ?? "Erreur inconnue.");
  return json as T;
}

function ChannelCell({ label, s, busy, onSet }: { label: string; s: ChannelState; busy: boolean; onSet: (on: boolean) => void }) {
  return (
    <div className="flex min-w-[170px] items-start gap-3">
      <button
        type="button"
        role="switch"
        aria-checked={s.allowed}
        aria-label={`${label} : ${s.allowed ? "retirer de la vente" : "remettre en vente"}`}
        disabled={busy}
        onClick={() => onSet(!s.allowed)}
        className={cx("relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#02C73A] focus-visible:ring-offset-1 disabled:opacity-50", s.allowed ? "bg-[#02B334]" : "bg-slate-300 dark:bg-slate-600")}
      >
        <span className={cx("absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all", s.allowed ? "left-[22px]" : "left-0.5")} />
      </button>
      <div className={cx("text-xs", TEXT[s.partial ? "NOT" : s.state])}>
        {busy ? "Enregistrement…" : s.text}
        {!busy && s.url ? (
          <a href={s.url} target="_blank" rel="noreferrer" className="block text-slate-500 underline">
            Voir la page
          </a>
        ) : null}
      </div>
    </div>
  );
}

function Screen() {
  const params = useSearchParams();
  const [show, setShow] = useState<Show>(() => SHOWS.find((s) => s.value === params.get("show"))?.value ?? "ALL");
  const [owner, setOwner] = useState(() => (params.get("owner") ?? "").toUpperCase());
  const [owners, setOwners] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [catalogue, setCatalogue] = useState(false);
  const [items, setItems] = useState<ProductView[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState<Record<string, true>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<string | null>(null);
  const request = useRef(0);

  const url = useCallback(
    (offset: number) => `${API}?${new URLSearchParams({ show, owner, search: term, offset: String(offset), ...(catalogue ? { catalogue: "1" } : {}) })}`,
    [show, owner, term, catalogue]
  );
  const load = useCallback(() => {
    const mine = ++request.current;
    setItems(null);
    setError(null);
    setPicked(new Set());
    call<{ items: ProductView[]; total: number; owners: string[] }>(url(0))
      .then((r) => {
        if (mine !== request.current) return;
        setItems(r.items);
        setTotal(r.total);
        if (r.owners.length) setOwners(r.owners);
      })
      .catch((e) => {
        if (mine === request.current) setError(e);
      });
  }, [url]);
  useEffect(load, [load]);
  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 400);
    return () => clearTimeout(t);
  }, [search]);

  const loadMore = async () => {
    setMore(true);
    try {
      const r = await call<{ items: ProductView[]; total: number }>(url(items?.length ?? 0));
      setItems((prev) => [...(prev ?? []), ...r.items.filter((x) => !prev?.some((y) => y.key === x.key))]);
      setTotal(r.total);
    } catch (e) {
      setError(e);
    } finally {
      setMore(false);
    }
  };

  const set = async (p: ProductView, channel: Channel, on: boolean) => {
    const id = `${p.key}|${channel}`;
    setBusy((b) => ({ ...b, [id]: true }));
    try {
      const r = await call<{ product: ProductView }>(API, { key: p.key, channel, on });
      setItems((prev) => prev?.map((x) => (x.key === p.key ? r.product : x)) ?? prev);
    } finally {
      setBusy(({ [id]: _done, ...rest }) => rest);
    }
  };
  const one = (p: ProductView, channel: Channel, on: boolean) => {
    setError(null);
    set(p, channel, on).catch(setError);
  };
  const bulk = async (channel: Channel, on: boolean) => {
    const list = (items ?? []).filter((p) => picked.has(p.key) && p.channels[channel].allowed !== on);
    const where = COLUMNS.find((c) => c.channel === channel)!.label;
    if (!list.length) return setProgress(on ? `Déjà autorisés sur ${where}.` : `Déjà retirés de ${where}.`);
    if (!window.confirm(`${on ? "Remettre" : "Retirer"} ${list.length} produit${list.length > 1 ? "s" : ""} ${on ? "sur" : "de"} ${where} ?`)) return;
    setError(null);
    const errors: string[] = [];
    for (const [i, p] of list.entries()) {
      setProgress(`${where} : ${i + 1} sur ${list.length}…`);
      await set(p, channel, on).catch((e: Error) => errors.push(`${p.name} : ${e.message}`));
    }
    setProgress(`${where[0].toUpperCase() + where.slice(1)} : ${list.length - errors.length} produit${list.length - errors.length > 1 ? "s" : ""} ${on ? "remis en vente" : "retirés"}.`);
    if (errors.length) setError(new Error(`${errors.length} pas passés. ${errors.slice(0, 3).join(" · ")}`));
  };

  const allPicked = Boolean(items?.length) && items!.every((p) => picked.has(p.key));
  return (
    <>
      <PageHeader title="Où c'est en vente" subtitle="Un interrupteur par canal, pour tout le produit : toutes les tailles, les paires des déposants et l'offre StockX comprises." />
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented<"stock" | "catalogue"> value={catalogue ? "catalogue" : "stock"} onChange={(v) => setCatalogue(v === "catalogue")} options={[{ value: "stock", label: "En stock" }, { value: "catalogue", label: "Tout le catalogue" }]} />
          <input className={cx(inputCls, "max-w-sm")} placeholder={catalogue ? "Nom, référence ou code-barres" : "Chercher dans le stock"} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Chercher un produit" />
          {!catalogue ? (
            <>
              <Segmented<Show> value={show} onChange={setShow} options={SHOWS} />
              <div className="w-56"><select className={inputCls} value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Propriétaire">
                <option value="">Tous les propriétaires</option>
                {owner && !owners.includes(owner) ? <option value={owner}>{ownerName(owner)}</option> : null}
                {owners.map((o) => <option key={o} value={o}>{ownerName(o)}</option>)}
              </select></div>
            </>
          ) : null}
        </div>

        {picked.size ? (
          <Notice tone="blue">
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-2 font-semibold">{picked.size} coché{picked.size > 1 ? "s" : ""}</span>
              {COLUMNS.map((c) => (
                <span key={c.channel} className="inline-flex gap-1">
                  <Btn size="sm" disabled={Object.keys(busy).length > 0} onClick={() => void bulk(c.channel, false)}>Retirer de {c.label}</Btn>
                  <Btn size="sm" variant="ghost" disabled={Object.keys(busy).length > 0} onClick={() => void bulk(c.channel, true)}>Remettre</Btn>
                </span>
              ))}
            </div>
          </Notice>
        ) : null}
        {progress ? <p className="text-sm text-slate-600 dark:text-slate-300">{progress}</p> : null}
        {error ? <ErrorNote error={error} onRetry={items ? undefined : load} /> : null}

        {!items && !error ? <Loading label={show === "ALL" ? undefined : "Lecture de tout le stock…"} /> : null}
        {items && items.length === 0 ? (
          <EmptyState title={catalogue && !term ? "Chercher un produit" : "Aucun produit"}>
            {catalogue ? (term ? "Rien dans le catalogue StockX pour cette recherche." : "Taper un nom, une référence ou un code-barres : même un produit sans paire en stock se retire d'ici.") : show === "REMOVED" ? "Rien n'est retiré à la main." : "Rien ne correspond à ce filtre."}
          </EmptyState>
        ) : null}
        {items?.length ? (
          <Card flush>
            <div className="overflow-x-auto">
              <table className={tableCls}>
                <thead className={theadCls}>
                  <tr>
                    <Th><input type="checkbox" aria-label="Tout cocher" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(items.map((p) => p.key)))} /></Th>
                    <Th>Produit</Th>
                    <Th className="text-right">Paires</Th>
                    {COLUMNS.map((c) => <Th key={c.channel}>{c.label[0].toUpperCase() + c.label.slice(1)}</Th>)}
                  </tr>
                </thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.key} className={rowCls}>
                      <Td><input type="checkbox" aria-label={`Cocher ${p.name}`} checked={picked.has(p.key)} onChange={() => setPicked((s) => { const n = new Set(s); if (!n.delete(p.key)) n.add(p.key); return n; })} /></Td>
                      <Td>
                        <div className="flex items-center gap-3">
                          <Thumb src={p.imageUrl} size={44} />
                          <div className="min-w-0">
                            <div className="font-medium text-slate-900 dark:text-slate-100">{p.name}</div>
                            <div className="text-xs text-slate-500">
                              <span className="font-mono">{p.styleCode ?? ""}</span>
                              {p.owners.length ? `${p.styleCode ? " · " : ""}${p.owners.map((o) => `${ownerName(o.owner)} ${o.pairs}`).join(" · ")}` : ""}
                            </div>
                          </div>
                        </div>
                      </Td>
                      <Td className="text-right tabular-nums">{p.pairs || "—"}</Td>
                      {COLUMNS.map((c) => (
                        <Td key={c.channel}>
                          <ChannelCell label={c.label} s={p.channels[c.channel]} busy={Boolean(busy[`${p.key}|${c.channel}`])} onSet={(on) => one(p, c.channel, on)} />
                        </Td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!catalogue && items.length < total ? (
              <div className="border-t border-slate-100 p-3 text-center dark:border-slate-800">
                <Btn onClick={() => void loadMore()} busy={more}>Afficher plus ({total - items.length})</Btn>
              </div>
            ) : null}
          </Card>
        ) : null}
      </div>
    </>
  );
}

export default function ChannelsPage() {
  return (
    <AdminFrame>
      <Suspense fallback={<Loading />}>
        <Screen />
      </Suspense>
    </AdminFrame>
  );
}
