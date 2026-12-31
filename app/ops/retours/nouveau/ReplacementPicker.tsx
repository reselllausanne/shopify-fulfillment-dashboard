"use client";

import * as React from "react";
import { Loader2, Search } from "lucide-react";
import { checkGoat } from "@/app/sav/_components/goatCheck";
import { cn } from "@/lib/cn";
import { Input } from "@/components/ui/input";
import { exchangeSplit, suggestedCustomerPays, type PurchaseCost } from "@/shopify/returns/exchangeOffer";
import { sortSizesForExchange } from "@/shopify/returns/exchangeSizeOrder";
import { chf } from "../../_lib/format";

/** What the customer gets instead of the article he sends back. */
export type Replacement = { variantId: string; title: string; size: string; price: number | null; cost: PurchaseCost | null; /** GOAT did not answer: it may be cheaper there. */ unsure?: boolean; /** Far dearer on StockX: being read on GOAT. */ checking?: boolean };

type Variant = { variantId: string; sku: string | null; title: string | null; optionLabel: string | null; unitPrice: number | null; available: boolean; cost?: PurchaseCost | null; dear?: boolean };
type Product = { productId: string; handle: string; title: string; imageUrl: string | null; price: number | null };

async function ask<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch("/api/ops/returns/replacements", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) throw new Error(String(data?.message || `Erreur ${res.status}`));
  return data as T;
}

const askSizes = async (body: Record<string, unknown>): Promise<Variant[]> => (await ask<{ variants: Variant[] }>(body)).variants;

const priceDelta = (paid: number | null, price: number | null) => (paid === null || price === null ? null : Math.round((price - paid) * 100) / 100);

/** What the article changes for the customer, as proposed (shopify/returns/exchangeOffer.ts): from our real cost when known. */
export function deltaWords(paid: number | null, price: number | null, cost: PurchaseCost | null = null, unsure = false): string {
  const delta = priceDelta(paid, price);
  if (delta === null) return "prix à vérifier";
  const s = exchangeSplit(delta, suggestedCustomerPays(paid, delta, cost));
  if (s.due > 0 && unsure) return "prix à vérifier";
  if (s.due > 0) return `+ ${chf(s.due)} à payer`;
  if (s.credit > 0) return `${chf(s.credit)} rendus`;
  return "même prix";
}

function Sizes({ variants, title, paid, currentSize, value, onPick, onChecked }: { variants: Variant[]; title: string; paid: number | null; currentSize: string | null; value: Replacement | null; onPick: (r: Replacement) => void; onChecked: (r: Replacement) => void }) {
  const sorted = React.useMemo(() => sortSizesForExchange(variants, currentSize), [variants, currentSize]);
  const label = (v: Variant) => v.optionLabel || v.title || v.sku || "?";
  const inStock = sorted.filter((v) => v.available);
  const gone = sorted.filter((v) => !v.available);
  const pick = (v: Variant) => {
    const r: Replacement = { variantId: v.variantId, title, size: label(v), price: v.unitPrice, cost: v.cost ?? null, checking: v.dear === true };
    onPick(r);
    if (v.dear) void checkGoat(v.variantId, paid, r.cost).then((g) => onChecked({ ...r, ...g, checking: false }));
  };
  /** A dear size says its price once picked and read on GOAT, never before. */
  const words = (v: Variant, on: boolean) => {
    if (!v.dear) return deltaWords(paid, v.unitPrice, v.cost ?? null);
    if (!on) return "bien plus chère";
    return value!.checking ? "vérification…" : deltaWords(paid, v.unitPrice, value!.cost, value!.unsure);
  };
  if (!inStock.length) return <p className="text-sm text-muted-foreground">Aucune taille disponible en ce moment.</p>;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2" role="group" aria-label={`Tailles, ${title}`}>
        {inStock.map((v) => {
          const on = value?.variantId === v.variantId;
          return (
            <button
              key={v.variantId}
              type="button"
              aria-pressed={on}
              onClick={() => pick(v)}
              className={cn("min-w-20 rounded-md border px-3 py-1.5 text-left text-sm transition-colors", on ? "border-primary bg-primary text-primary-foreground" : "hover:border-primary/60")}
            >
              <span className="block font-semibold tabular-nums">{label(v)}</span>
              <span className={cn("block text-xs tabular-nums", on ? "opacity-80" : "text-muted-foreground")}>{words(v, on)}</span>
            </button>
          );
        })}
      </div>
      {gone.length > 0 && <p className="text-xs text-muted-foreground">Pas disponibles : {gone.map(label).join(", ")}.</p>}
    </div>
  );
}

/** « Échange de taille »: the other sizes of the article bought. */
export function SizePicker({ variantId, title, paid, currentSize, value, onPick, onChecked }: { variantId: string | null; title: string; paid: number | null; currentSize: string | null; value: Replacement | null; onPick: (r: Replacement) => void; onChecked: (r: Replacement) => void }) {
  const [variants, setVariants] = React.useState<Variant[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let live = true;
    setVariants(null);
    setError(null);
    if (!variantId) {
      setVariants([]);
      return;
    }
    askSizes({ variantId, paid })
      .then((list) => live && setVariants(list))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [variantId, paid]);
  if (error) return <p className="text-sm text-destructive">{error}</p>;
  if (!variants) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Lecture des tailles…</p>;
  if (!variants.length) return <p className="text-sm text-muted-foreground">Cet article n&apos;est plus sur le site : choisir un autre modèle.</p>;
  return <Sizes variants={variants} title={title} paid={paid} currentSize={currentSize} value={value} onPick={onPick} onChecked={onChecked} />;
}

/** « Échange contre un autre modèle »: search by name or reference, open an article, pick the size. */
export function ModelPicker({ paid, currentSize, value, onPick, onChecked }: { paid: number | null; currentSize: string | null; value: Replacement | null; onPick: (r: Replacement) => void; onChecked: (r: Replacement) => void }) {
  const [q, setQ] = React.useState("");
  const [products, setProducts] = React.useState<Product[] | null>(null);
  const [searching, setSearching] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState<string | null>(null);
  const [sizes, setSizes] = React.useState<Record<string, Variant[]>>({});
  // A slow earlier search never overwrites a newer one.
  const token = React.useRef(0);

  React.useEffect(() => {
    const typed = q.trim();
    const mine = ++token.current;
    if (typed.length < 2) {
      setProducts(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = window.setTimeout(() => {
      ask<{ products: Product[] }>({ q: typed })
        .then((d) => {
          if (mine !== token.current) return;
          setProducts(d.products);
          setError(null);
        })
        .catch((e: Error) => mine === token.current && setError(e.message))
        .finally(() => mine === token.current && setSearching(false));
    }, 250);
    return () => window.clearTimeout(t);
  }, [q]);

  const toggle = (p: Product) => {
    const next = open === p.handle ? null : p.handle;
    setOpen(next);
    if (!next || sizes[next]) return;
    askSizes({ handle: next, paid })
      .then((list) => setSizes((s) => ({ ...s, [next]: list })))
      .catch((e: Error) => setError(e.message));
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nom ou référence, ex. Shox TL ou AV3595-400" aria-label="Chercher le nouveau modèle" className="h-10 pl-9 pr-9" />
        {searching && <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {products && !products.length && !searching && <p className="text-sm text-muted-foreground">Rien trouvé pour « {q.trim()} ».</p>}
      {products && products.length > 0 && (
        <ul className="max-h-96 space-y-1.5 overflow-y-auto pr-1">
          {products.map((p) => (
            <li key={p.handle} className={cn("rounded-md border", open === p.handle && "border-primary/60")}>
              <button type="button" aria-expanded={open === p.handle} onClick={() => toggle(p)} className="flex w-full items-center gap-3 p-2 text-left">
                {p.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={p.imageUrl} alt="" loading="lazy" className="size-12 shrink-0 rounded bg-white object-contain" />
                ) : (
                  <span className="size-12 shrink-0 rounded bg-muted" />
                )}
                <span className="min-w-0 flex-1 text-sm font-medium">{p.title}</span>
                {p.price !== null && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">dès {chf(p.price)}</span>}
              </button>
              {open === p.handle && (
                <div className="border-t p-3">
                  {sizes[p.handle] ? (
                    <Sizes variants={sizes[p.handle]} title={p.title} paid={paid} currentSize={currentSize} value={value} onPick={onPick} onChecked={onChecked} />
                  ) : (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Lecture des tailles…</p>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
