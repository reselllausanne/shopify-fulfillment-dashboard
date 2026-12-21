"use client";

import { useEffect, useState } from "react";
import type { MarketLine, MarketPrices } from "@/lib/market/resalePrices";

const NAME: Record<MarketLine["source"], string> = { stockx: "StockX", goat: "GOAT", google: "Google Shopping" };
const chf = (n: number | null | undefined) => (n == null ? "—" : `${Math.round(n)} CHF`);

function Line({ l }: { l: MarketLine }) {
  const s = l.summary;
  const name = l.url ? (
    <a href={l.url} target="_blank" rel="noopener noreferrer" className="underline decoration-zinc-600">
      {NAME[l.source]}
    </a>
  ) : (
    NAME[l.source]
  );
  if (!s.count) {
    return (
      <div className="flex justify-between gap-2 text-zinc-500">
        <span>{name}</span>
        <span className="text-right">
          {l.missing ?? "rien"}
          {l.askChf != null ? ` · offre ${chf(l.askChf)}` : ""}
        </span>
      </div>
    );
  }
  const detail =
    l.kind === "sales"
      ? `${s.count} vente${s.count > 1 ? "s" : ""}${s.days != null ? ` en ${s.days} j` : ""}`
      : `${s.count} offre${s.count > 1 ? "s" : ""}, ${chf(s.minChf)}–${chf(s.maxChf)}`;
  return (
    <div className="flex justify-between gap-2">
      <span className="text-zinc-400">
        {name} <span className="text-zinc-500">{l.kind === "sales" ? "ventes" : "prix affichés"}</span>
      </span>
      <span className="text-right">
        <span className="font-medium">{chf(s.medianChf)}</span>
        <span className="text-zinc-500">
          {" "}
          ({detail}){l.askChf != null ? ` · offre ${chf(l.askChf)}` : ""}
        </span>
      </span>
    </div>
  );
}

/** What the pair sells for elsewhere: StockX and GOAT sales of 180 days, Google Shopping prices, one estimate. */
export function MarketPanel({ styleColor, sizeEu, gtin, name, tagChf }: { styleColor: string | null; sizeEu: string | null; gtin: string | null; name: string | null; tagChf: number | null }) {
  const [market, setMarket] = useState<MarketPrices | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");

  useEffect(() => {
    setMarket(null);
    if (!styleColor || !sizeEu) return;
    const ctrl = new AbortController();
    setState("loading");
    const q = new URLSearchParams({ style: styleColor, size: sizeEu, ...(gtin ? { gtin } : {}), ...(name ? { name } : {}) });
    fetch(`/api/aubonne/market?${q.toString()}`, { cache: "no-store", signal: ctrl.signal })
      .then((r) => r.json())
      .then((d: { ok: boolean; market?: MarketPrices }) => {
        if (!d.ok || !d.market) throw new Error("market");
        setMarket(d.market);
        setState("idle");
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setState("error");
      });
    return () => ctrl.abort();
  }, [styleColor, sizeEu, gtin, name]);

  if (!styleColor || !sizeEu) return null;
  const gain = market?.estimateChf != null && tagChf != null ? market.estimateChf - tagChf : null;
  return (
    <div className="space-y-1 rounded border border-zinc-800 bg-zinc-950/60 p-2 text-sm">
      <div className="flex justify-between text-xs text-zinc-400">
        <span>Prix du marché · EU {sizeEu}</span>
        {state === "loading" ? <span>recherche…</span> : state === "error" ? <span className="text-red-400">indisponible</span> : null}
      </div>
      {market ? (
        <>
          {market.lines.map((l) => (
            <Line key={l.source} l={l} />
          ))}
          <div className="flex justify-between gap-2 border-t border-zinc-800 pt-1">
            <span className="text-zinc-400">Revente estimée{market.estimateFrom === "offers" ? " (prix affichés)" : ""}</span>
            <span className="text-right font-semibold">
              {chf(market.estimateChf)}
              {gain != null ? <span className={gain >= 0 ? "text-emerald-400" : "text-red-400"}> · {gain >= 0 ? "+" : ""}{Math.round(gain)} CHF vs étiquette</span> : null}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}
