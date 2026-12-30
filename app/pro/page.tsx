"use client";

import { useEffect, useRef, useState } from "react";

type Product = { handle: string; title: string; imageUrl: string | null; price: number | null };
type Variant = { variantId: string; optionLabel: string | null; unitPrice: number | null };
type Line = { variantId: string; title: string; size: string; price: number; quantity: number; isOffer: boolean; offer: string; imageUrl: string | null };

const DISCOUNT = 10;
const chf = (n: number) => `CHF ${n.toFixed(2)}`;
// What the shop pays us for a pair sold at n. Same rounding as the draft (lib/pro/portal.ts).
const pay = (n: number) => Math.round(n * (100 - DISCOUNT)) / 100;
const field = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100";
const card = "rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900";
const LETTERS = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];
// Shopify keeps sizes in the order they were added. "36 2/3" sits between 36 and 37.
const sizeRank = (label: string | null) => {
  const letter = LETTERS.indexOf((label ?? "").trim().toUpperCase());
  if (letter >= 0) return 1000 + letter;
  const m = (label ?? "").match(/(\d+(?:\.\d+)?)(?:\s+(\d)\/(\d))?/);
  return m ? Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0) : 2000;
};
const EMPTY = { customerName: "", phone: "", email: "", street: "", zip: "", city: "", note: "" };

export default function ProPage() {
  const [key, setKey] = useState<string | null>(null);
  const [tab, setTab] = useState<"order" | "offer">("order");
  const [q, setQ] = useState("");
  const [products, setProducts] = useState<Product[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const currentQ = useRef("");
  const [open, setOpen] = useState<{ handle: string; variants: Variant[] | null } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [client, setClient] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState("");
  const loaded = useRef(false);

  // The key stays in this browser so that a bookmark without it keeps working; the cart survives a reload.
  useEffect(() => {
    const fromUrl = new URLSearchParams(location.search).get("k");
    if (fromUrl) localStorage.setItem("pro-key", fromUrl);
    setKey(fromUrl ?? localStorage.getItem("pro-key") ?? "");
    try {
      setLines(JSON.parse(localStorage.getItem("pro-cart") ?? "[]"));
    } catch {}
  }, []);
  useEffect(() => {
    if (loaded.current) localStorage.setItem("pro-cart", JSON.stringify(lines));
    else loaded.current = true;
  }, [lines]);

  const api = async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { ...init, headers: { "x-pro-key": key ?? "", "Content-Type": "application/json" } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Erreur, réessayez.");
    return body;
  };

  useEffect(() => {
    if (key == null) return;
    let stale = false;
    currentQ.current = q;
    // The old results go at once: left on screen while the new ones load, they read as a wrong answer.
    setProducts(null);
    setNext(null);
    setOpen(null);
    const t = setTimeout(async () => {
      try {
        const body = await api(`/api/pro/catalog?q=${encodeURIComponent(q)}`);
        if (!stale) {
          setProducts(body.products);
          setNext(body.next);
          setError("");
        }
      } catch (e: any) {
        if (!stale) setError(e.message);
      }
    }, 300);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, key]);

  const more = async () => {
    setLoadingMore(true);
    try {
      const body = await api(`/api/pro/catalog?q=${encodeURIComponent(q)}&after=${encodeURIComponent(next!)}`);
      if (currentQ.current === q) {
        setProducts((all) => {
          const seen = new Set((all ?? []).map((p) => p.handle));
          return [...(all ?? []), ...(body.products as Product[]).filter((p) => !seen.has(p.handle))];
        });
        setNext(body.next);
      }
    } catch (e: any) {
      setError(e.message);
    }
    setLoadingMore(false);
  };

  const show = async (handle: string) => {
    if (open?.handle === handle) return setOpen(null);
    setOpen({ handle, variants: null });
    try {
      const body = await api(`/api/pro/catalog?handle=${encodeURIComponent(handle)}`);
      setOpen((o) => (o?.handle === handle ? { handle, variants: [...(body.variants as Variant[])].sort((a, b) => sizeRank(a.optionLabel) - sizeRank(b.optionLabel)) } : o));
    } catch (e: any) {
      setError(e.message);
    }
  };

  const add = (p: Product, v: Variant) => {
    if (v.unitPrice == null) return;
    const isOffer = tab === "offer";
    setSent("");
    setLines((all) => {
      const i = all.findIndex((l) => l.variantId === v.variantId && l.isOffer === isOffer);
      if (i >= 0) return all.map((l, j) => (j === i ? { ...l, quantity: Math.min(20, l.quantity + 1) } : l));
      return [...all, { variantId: v.variantId, title: p.title, size: v.optionLabel ?? "", price: v.unitPrice!, quantity: 1, isOffer, offer: "", imageUrl: p.imageUrl }];
    });
  };
  const patch = (i: number, change: Partial<Line>) => setLines((all) => all.map((l, j) => (j === i ? { ...l, ...change } : l)));
  // The sale price: what the shop's customer pays.
  const unit = (l: Line) => (l.isOffer && Number(l.offer) > 0 ? Math.min(Number(l.offer), l.price) : l.price);
  const total = lines.reduce((s, l) => s + unit(l) * l.quantity, 0);
  const due = lines.reduce((s, l) => s + pay(unit(l)) * l.quantity, 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lines.some((l) => l.isOffer && !(Number(l.offer) > 0))) return setError("Indiquez le prix de vente.");
    setBusy(true);
    setError("");
    try {
      const body = await api("/api/pro/order", {
        method: "POST",
        body: JSON.stringify({ ...client, lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, offer: l.isOffer ? Number(l.offer) : null })) }),
      });
      setSent(body.name);
      setLines([]);
      setClient(EMPTY);
    } catch (err: any) {
      setError(err.message);
    }
    setBusy(false);
  };

  const input = (name: keyof typeof EMPTY, label: string, extra?: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input className={field} placeholder={label} aria-label={label} value={client[name]} onChange={(e) => setClient({ ...client, [name]: e.target.value })} {...extra} />
  );

  return (
    <main className="mx-auto max-w-5xl space-y-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Resell Lausanne</h1>
        <a href="#panier" className="text-sm font-medium underline">
          Panier ({lines.reduce((n, l) => n + l.quantity, 0)}) · vous payez {chf(due)}
        </a>
      </header>
      <div className="flex gap-2">
        {(["order", "offer"] as const).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={`rounded-lg px-4 py-2 text-sm font-medium ${tab === t ? "bg-slate-900 text-white dark:bg-white dark:text-slate-900" : "border border-slate-300 dark:border-slate-700"}`}>
            {t === "order" ? "Commander" : "Proposer un prix"}
          </button>
        ))}
      </div>
      <input className={field} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rechercher" aria-label="Rechercher" type="search" />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {products?.map((p) => (
          <div key={p.handle} className={`${card} ${open?.handle === p.handle ? "col-span-2 sm:col-span-3 lg:col-span-4" : ""}`}>
            <button type="button" onClick={() => show(p.handle)} className="w-full text-left">
              {p.imageUrl && <img src={p.imageUrl} alt="" loading="lazy" className="mx-auto h-28 object-contain" />}
              <div className="mt-2 text-sm font-medium">{p.title}</div>
              {p.price != null && (
                <div className="mt-1">
                  <div className="text-xs text-slate-500">Vente dès {chf(p.price)}</div>
                  <div className="text-sm font-semibold">
                    Vous payez <span className="whitespace-nowrap">{chf(pay(p.price))}</span>
                  </div>
                </div>
              )}
            </button>
            {open?.handle === p.handle && (
              <div className="mt-3 flex flex-wrap gap-2">
                {open.variants == null && <span className="text-sm">Chargement…</span>}
                {open.variants?.length === 0 && <span className="text-sm">Aucune taille disponible.</span>}
                {open.variants?.map((v) => (
                  <button key={v.variantId} type="button" onClick={() => add(p, v)} className="rounded-lg border border-slate-300 px-3 py-1 text-sm hover:border-slate-900 active:bg-slate-200 dark:border-slate-700">
                    <b>{v.optionLabel}</b>
                    {v.unitPrice != null && (
                      <>
                        <span className="block text-xs text-slate-500">Vente {chf(v.unitPrice)}</span>
                        <span className="block text-xs font-semibold">Vous payez {chf(pay(v.unitPrice))}</span>
                      </>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {products == null && !error && <p className="text-sm text-slate-500">Chargement…</p>}
      {products?.length === 0 && <p className="text-sm text-slate-500">Aucun résultat.</p>}
      {next && (
        <button type="button" onClick={more} disabled={loadingMore} className="w-full rounded-lg border border-slate-300 py-2 text-sm font-medium disabled:opacity-40 dark:border-slate-700">
          {loadingMore ? "Chargement…" : "Voir plus"}
        </button>
      )}

      <form id="panier" onSubmit={submit} className={`${card} space-y-3`}>
        <h2 className="font-semibold">Panier</h2>
        {sent && <p className="rounded-lg bg-emerald-100 p-3 text-sm text-emerald-900">Envoyé ({sent})</p>}
        {lines.map((l, i) => (
          <div key={`${l.variantId}-${l.isOffer}`} className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2 text-sm dark:border-slate-800">
            {l.imageUrl && <img src={l.imageUrl} alt="" className="h-10 w-10 object-contain" />}
            <div className="min-w-40 flex-1">
              <div className="font-medium">{l.title}</div>
              <div className="text-slate-500">
                Taille {l.size}
                {l.isOffer && ` · site ${chf(l.price)}`}
              </div>
            </div>
            {l.isOffer && <input type="number" min="1" step="0.05" required value={l.offer} onChange={(e) => patch(i, { offer: e.target.value })} placeholder="Prix de vente" aria-label="Prix de vente" className={`${field} !w-32`} />}
            <input type="number" min="1" max="20" value={l.quantity} onChange={(e) => patch(i, { quantity: Math.max(1, Math.min(20, Math.floor(Number(e.target.value)) || 1)) })} aria-label="Quantité" className={`${field} !w-20`} />
            <div className="ml-auto w-44 text-right">
              {l.isOffer && !(Number(l.offer) > 0) ? (
                "—"
              ) : (
                <>
                  <div className="text-slate-500">Vente {chf(unit(l) * l.quantity)}</div>
                  <b>Vous payez {chf(pay(unit(l)) * l.quantity)}</b>
                </>
              )}
            </div>
            <button type="button" onClick={() => setLines((all) => all.filter((_, j) => j !== i))} aria-label="Retirer" className="px-2 text-lg">×</button>
          </div>
        ))}
        {lines.length > 0 && (
          <dl className="ml-auto max-w-xs space-y-1 text-sm">
            <div className="flex justify-between gap-4">
              <dt>Prix de vente</dt>
              <dd>{chf(total)}</dd>
            </div>
            <div className="flex justify-between gap-4 text-emerald-600">
              <dt>Votre gain {DISCOUNT} %</dt>
              <dd>− {chf(total - due)}</dd>
            </div>
            <div className="flex justify-between gap-4 border-t border-slate-200 pt-1 text-lg font-semibold dark:border-slate-700">
              <dt>Vous payez</dt>
              <dd>{chf(due)}</dd>
            </div>
          </dl>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          {input("customerName", "Nom du client *", { required: true })}
          {input("phone", "Téléphone", { type: "tel" })}
          {input("email", "E-mail", { type: "email" })}
          {input("street", "Rue et numéro")}
          {input("zip", "NPA", { inputMode: "numeric" })}
          {input("city", "Localité")}
        </div>
        {input("note", "Remarque")}
        {error && <p role="alert" className="text-sm font-medium text-red-600">{error}</p>}
        <button disabled={busy || !lines.length} className="w-full rounded-lg bg-slate-900 py-3 font-medium text-white disabled:opacity-40 dark:bg-white dark:text-slate-900">
          {busy ? "Envoi…" : "Envoyer"}
        </button>
      </form>
    </main>
  );
}
