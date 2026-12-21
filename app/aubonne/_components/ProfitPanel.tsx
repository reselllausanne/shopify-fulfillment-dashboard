"use client";

import { useEffect, useState } from "react";
import {
  verdictAtTag,
  type AnyScan,
  type TagVerdict,
  type VolumeTier,
} from "@/lib/market/anyScanRules";
import type { MarketLine } from "@/lib/market/resalePrices";

const chf = (n: number | null | undefined) =>
  n == null ? "—" : `${Math.round(n)} CHF`;

const CODE_STYLE: Record<TagVerdict["code"], string> = {
  ACHETER: "bg-emerald-600 text-white",
  POTENTIEL: "bg-amber-400 text-black",
  NON: "bg-red-600 text-white",
  PRIX: "bg-sky-700 text-white",
};
const VOLUME_STYLE: Record<VolumeTier, string> = {
  FORT: "text-emerald-400",
  MOYEN: "text-sky-400",
  FAIBLE: "text-amber-300",
  INCONNU: "text-zinc-500",
};
const PAIR_NAME: Record<MarketLine["source"], string> = {
  stockx: "StockX",
  goat: "GOAT",
  google: "Google",
};

function Link({
  href,
  children,
}: {
  href: string | null | undefined;
  children: React.ReactNode;
}) {
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-zinc-600"
    >
      {children}
    </a>
  ) : (
    <>{children}</>
  );
}

/**
 * Any barcode: is it worth buying at the tag price to sell on Galaxus (or anywhere)? The price we can hope for,
 * what a sale leaves, how well it may sell, and where it was seen.
 */
export function ProfitPanel({
  gtin,
  name,
  styleColor,
  sizeEu,
  tagChf,
  onScan,
}: {
  gtin: string;
  name: string | null;
  styleColor: string | null;
  sizeEu: string | null;
  tagChf: number | null;
  onScan?: (scan: AnyScan | null) => void;
}) {
  const [scan, setScan] = useState<AnyScan | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");

  useEffect(() => {
    setScan(null);
    onScan?.(null);
    const ctrl = new AbortController();
    setState("loading");
    const q = new URLSearchParams({
      gtin,
      ...(name ? { name } : {}),
      ...(styleColor ? { style: styleColor } : {}),
      ...(sizeEu ? { size: sizeEu } : {}),
    });
    fetch(`/api/aubonne/any?${q.toString()}`, {
      cache: "no-store",
      signal: ctrl.signal,
    })
      .then((r) => r.json())
      .then((d: { ok: boolean; scan?: AnyScan }) => {
        if (!d.ok || !d.scan) throw new Error("scan");
        setScan(d.scan);
        onScan?.(d.scan);
        setState("idle");
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setState("error");
      });
    return () => ctrl.abort();
    // onScan is a setter from the page: not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gtin, name, styleColor, sizeEu]);

  const a = scan?.advice ?? null;
  const v = a ? verdictAtTag(a, tagChf) : null;
  return (
    <div className="space-y-2 rounded border border-zinc-800 bg-zinc-950/60 p-2 text-sm">
      <div className="flex justify-between text-xs text-zinc-400">
        <span>Rentabilité (Galaxus ou ailleurs)</span>
        {state === "loading" ? (
          <span>recherche…</span>
        ) : state === "error" ? (
          <span className="text-red-400">indisponible</span>
        ) : null}
      </div>

      {a && v ? (
        <>
          {a.sellInclChf == null ? (
            <div className="rounded bg-zinc-800 px-3 py-2 text-center">
              Aucun prix de vente trouvé
            </div>
          ) : (
            <div
              className={`rounded px-3 py-2 text-center ${CODE_STYLE[v.code]}`}
            >
              {v.code === "PRIX" ? (
                <div className="text-lg font-bold">
                  Achat max {chf(a.maxTagChf)}
                </div>
              ) : (
                <>
                  <div className="text-lg font-bold">{v.code}</div>
                  <div className="text-xs opacity-90">
                    Gain {chf(v.profitChf)}
                    {v.marginPct != null ? ` · ${v.marginPct} %` : ""} · achat
                    max {chf(a.maxTagChf)}
                  </div>
                </>
              )}
            </div>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-zinc-400">Vendable</dt>
            <dd className="text-right">
              <span className="font-semibold">{chf(a.sellInclChf)}</span>
              {a.basis ? (
                <div className="text-xs text-zinc-500">{a.basis}</div>
              ) : null}
            </dd>
            <dt className="text-zinc-400">Une vente nous laisse</dt>
            <dd className="text-right font-medium">{chf(a.netChf)}</dd>
            <dt className="text-zinc-400">Volume</dt>
            <dd className="text-right">
              <span className={`font-semibold ${VOLUME_STYLE[a.volume]}`}>
                {a.volume}
              </span>
              <div className="text-xs text-zinc-500">
                {a.volumeWhy.join(" · ")}
              </div>
            </dd>
            {a.cheapest ? (
              <>
                <dt className="text-amber-300">Moins cher ailleurs</dt>
                <dd className="text-right text-amber-300">
                  {a.cheapest.seller} {chf(a.cheapest.priceChf)}
                </dd>
              </>
            ) : null}
          </dl>

          {scan!.shops.length ? (
            <div className="text-xs text-zinc-400">
              Boutiques :{" "}
              {scan!.shops.slice(0, 6).map((o, i) => (
                <span key={`${o.seller}-${i}`}>
                  {i ? " · " : ""}
                  <Link href={o.url}>
                    {o.seller} {chf(o.priceChf)}
                  </Link>
                </span>
              ))}
            </div>
          ) : null}
          {scan!.amazon ? (
            <div className="text-xs text-zinc-400">
              <Link href={scan!.amazon.url}>Amazon.de</Link>{" "}
              {chf(scan!.amazon.priceChf)}
              {scan!.amazon.rating != null ? ` · ★${scan!.amazon.rating}` : ""}
              {scan!.amazon.reviews ? ` (${scan!.amazon.reviews} avis)` : ""}
              {scan!.amazon.boughtLastMonth != null
                ? ` · ${scan!.amazon.boughtLastMonth}+ par mois`
                : ""}
            </div>
          ) : null}
          {scan!.pair
            ? scan!.pair.lines
                .filter((l) => l.kind === "sales")
                .map((l) => (
                  <div key={l.source} className="text-xs text-zinc-400">
                    <Link href={l.url}>{PAIR_NAME[l.source]}</Link>{" "}
                    {l.summary.count
                      ? `ventes ${chf(l.summary.medianChf)} (${l.summary.count} en ${l.summary.days ?? "?"} j)`
                      : (l.missing ?? "rien")}
                    {l.askChf != null ? ` · offre ${chf(l.askChf)}` : ""}
                  </div>
                ))
            : null}
        </>
      ) : null}
    </div>
  );
}
